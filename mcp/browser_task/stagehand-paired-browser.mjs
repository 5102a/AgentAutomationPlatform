import { applyViewport, currentViewport } from './mobile-device.mjs';
import { dispatchTouchAction } from './touch-input.mjs';
import { attachControl } from './control.mjs';
import { randomUUID } from 'node:crypto';
import { access, mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { McpServer } from '@modelcontextprotocol/sdk/server/mcp.js';
import { z } from 'zod';
import { normalizeClipRect } from './screencast-recorder.mjs';
import { sanitizeReplayUrl } from '../shared/recipe-compiler.mjs';
import { computeActionFingerprint, openStateKernel } from '../shared/state-kernel.mjs';
import { transcodePngBufferToJpeg } from '../shared/video-encoder.mjs';
import { assertAttachTabStartUrlCompatible } from './attach-tab.mjs';
import { createPointActionGuard, extractElementPointLabel, isMutatingAction, isPointGuardEligibleAction } from './browser-task-guard.mjs';
import { attachDispatchReceiptToResult, createDispatchState } from './dispatch-state.mjs';
import {
  classifyNetworkFailureSeverity,
  formatActionVerificationBanner,
  verifyActionControlState,
  waitForAdaptiveSettle,
} from './action-settle.mjs';
import { formatTransientEventsBanner, installPagePulseInPage, readPagePulseInPage } from './page-pulse.mjs';
import { createSnapshotDeltaTracker } from './snapshot-delta.mjs';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import { browserBatchSteps, runBrowserBatch } from './browser-batch.mjs';
import {
  COORD_GRID_CONTAINER_ID,
  capturePageStateTelemetryInPage,
  clearCoordinateGridInPage,
  formatStateDeltaBanner,
  renderCoordinateGridInPage,
  runMultiEnvFrontendAudit,
} from './frontend-audit.mjs';
import { GUIDE_CONTAINER_ID, clearGuideInPage } from './guide-overlay.mjs';
import { createHumanizeController } from './humanize.mjs';
import { registerPairedDevtoolsTool } from './paired-devtools.mjs';
import { narratePairedAction, registerPairedGuideTool } from './paired-guide.mjs';
import { createPairedRecordingController, registerPairedRecordingTool } from './paired-recording.mjs';
import { dispatchPointerAction, isCoordinatePointerOp } from './pointer-actions.mjs';
import { measureClipSelectorInPage } from './safe-scroll.mjs';
import { applyRecordingViewportDpr } from './screencast-recorder.mjs';
import { collectSnapshotVisibleIds, fetchPairedDownload, formatPairedSnapshot, isPageLink, resolvePairedDownload, resolvePairedLink, waitForPairedNavigation } from './stagehand-paired-snapshot.mjs';
import { assertAllowedPage } from './session-routing.mjs';
import { connectStagehandNative } from './stagehand-native-client.mjs';
import { isContextNotReadyError, navigateWithHealing, STANDARD_PROBE } from './stagehand-navigation-heal.mjs';
import { showBrowserAction, withActionCursor } from './stagehand/facade/action-visual.js';
import { normalizeSnapshotId, RefActionSchema } from './stagehand/facade/contract.js';
import { browserTargetIdentity, evaluateTargetIdentitiesChunked, guardedSnapshotAction, targetXPath } from './stagehand/facade/target-identity.js';

const identityWithCursor = withActionCursor(browserTargetIdentity);

function isSameDocumentUrl(before, after) {
  try {
    const a = new URL(before);
    const b = new URL(after);
    return a.origin === b.origin && a.pathname.replace(/\/+$/, '') === b.pathname.replace(/\/+$/, '');
  } catch {
    return before === after;
  }
}

function isSameNavigationUrl(target, current) {
  if (!target || !current) return false;
  try {
    return new URL(target).href === new URL(current).href;
  } catch {
    return String(target) === String(current);
  }
}

export async function capturePairedScreenshot(page, params, assist = true) {
  const capture = () => page.sendCDP('Page.captureScreenshot', {
    ...params,
    ...(params.format === 'png' && { optimizeForSpeed: true }),
  });
  if (!assist) return capture();

  let wake;
  // A low-resolution screencast keeps hidden tabs rendering without changing their viewport or focus.
  const timer = setTimeout(() => {
    wake = page.sendCDP('Page.startScreencast', { format: 'jpeg', quality: 20, maxWidth: 64, maxHeight: 64 })
      .then(() => true, () => false);
  }, 800);
  timer.unref();
  try {
    return await capture();
  } finally {
    clearTimeout(timer);
    if (wake && await wake) await page.sendCDP('Page.stopScreencast', {}).catch(() => {});
  }
}

/** 单张内联截图的上限：standard 档压低 token，high 档用于前端视觉验收与审美比对。 */
const MAX_INLINE_PNG_PREVIEW_BYTES = 220_000;
const HIGH_FIDELITY_INLINE_PREVIEW_BYTES = 1_100_000;

/**
 * 把截图压到能安全内联给模型的尺寸。
 *
 * 此前只有"PNG 太大就转 JPEG"这一步，转完不再检查——整页截图（长列表、无限滚动）
 * 即使 JPEG 也可能几 MB，直接塞进 MCP 响应会让模型请求失败，表现为任务莫名其妙
 * 中断。这里逐级降质量、再超就裁掉纵向尺寸，最后仍超就明确告知调用方改看视口截图。
 *
 * 注意：这个函数从 createStagehandPairedBrowser 内部移出过一次，导致它看不到
 * 内层的 captureRawImage，运行时报 "captureRawImage is not defined"——
 * 截图能力整个失效，而错误信息只说"未定义"，很难联想到作用域。
 * 它必须和 captureRawImage 处在同一个闭包里。
 */
/**
 * 自包含的跨界 XPath 解析与目标探测（支持主文档、同源 iframe 嵌套与 Open Shadow DOM `//`）。
 * 供 extractStableCssSelectorByXPath、exportDownloadLinks、clickProbeRaw 与 upload 共用，避免多份实现漂移。
 */
function resolveAndInspectXPathInPage({ xpath, mode }) {
  const evalStep = (root, seg) => {
    if (!root || !seg) return null;
    const ownerDoc = root.nodeType === 9 ? root : (root.ownerDocument || document);
    const isDoc = root.nodeType === 9;
    const expr = isDoc ? seg : (seg.startsWith('./') || seg.startsWith('/') ? seg.replace(/^\/+/, './') : './' + seg);
    try {
      const node = ownerDoc.evaluate(expr, root, null, XPathResult.FIRST_ORDERED_NODE_TYPE, null).singleNodeValue;
      if (node) return node;
    } catch {}
    let cur = root;
    for (const part of seg.replace(/^\/+/, '').split('/').filter(Boolean)) {
      if (part.startsWith('text()')) return cur;
      const m = /^([a-zA-Z0-9_:-]+)(?:\[(\d+)\])?$/.exec(part);
      if (!m) return null;
      const tag = m[1].toLowerCase();
      const idx = m[2] ? Number(m[2]) - 1 : 0;
      const children = Array.from(cur.children ?? []).filter(c => String(c.tagName || '').toLowerCase() === tag);
      cur = children[idx];
      if (!cur) return null;
    }
    return cur;
  };
  const evalInDoc = (doc, rawPath) => {
    if (!doc || !rawPath) return null;
    const iframeMatch = /^(.*?\/iframe(?:\[\d+\])?)(\/html(?:\[\d+\])?\/.*)$/i.exec(rawPath);
    if (iframeMatch) {
      const iframeEl = evalInDoc(doc, iframeMatch[1]);
      let childDoc = null;
      try { childDoc = iframeEl?.contentDocument ?? null; } catch { childDoc = null; }
      if (!childDoc) return null;
      return evalInDoc(childDoc, iframeMatch[2]);
    }
    const shadowHopIdx = rawPath.indexOf('//', 1);
    if (shadowHopIdx === -1) {
      return evalStep(doc, rawPath);
    }
    const segments = [rawPath.slice(0, shadowHopIdx), ...rawPath.slice(shadowHopIdx + 2).split('//')];
    let cur = evalStep(doc, segments[0]);
    for (let i = 1; i < segments.length && cur; i += 1) {
      const host = cur.nodeType === 3 ? cur.parentElement : cur;
      if (!host?.shadowRoot) return null;
      cur = evalStep(host.shadowRoot, segments[i]);
    }
    return cur;
  };
  try {
    if (typeof xpath !== 'string' || !xpath) return null;
    const rawNode = evalInDoc(document, xpath);
    const el = rawNode?.nodeType === 3 ? rawNode.parentElement : rawNode;
    if (!el || el.nodeType !== 1) return null;
    if (mode === 'fileInput') {
      if (el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file') return el;
      return el.querySelector?.('input[type="file"]') || null;
    }
    if (mode === 'downloadLink') {
      const anchor = el.closest?.('a[download][href]');
      const ownerLoc = anchor?.ownerDocument?.defaultView?.location || location;
      return Boolean(anchor && /^https?:$/.test(anchor.protocol)
        && anchor.href !== ownerLoc.href && !anchor.hash && !anchor.username && !anchor.password && !anchor.hasAttribute('onclick'));
    }
    const extractClickProbe = () => {
      const isFileInput = el.tagName === 'INPUT' && String(el.type || '').toLowerCase() === 'file';
      const blankAnchor = el.closest?.('a[target="_blank"][href]') || null;
      const anyAnchor = blankAnchor || el.closest?.('a[href]') || null;
      let externalProtocol = null;
      if (anyAnchor) {
        const rawHref = (anyAnchor.getAttribute('href') || '').trim();
        const protoMatch = /^([a-z][a-z0-9+.-]*):/i.exec(rawHref);
        if (protoMatch) {
          const proto = protoMatch[1].toLowerCase();
          if (!['http', 'https', 'javascript', 'blob', 'data', 'about'].includes(proto)) {
            externalProtocol = { protocol: `${proto}:`, href: rawHref.slice(0, 200) };
          }
        }
      }
      const target = anyAnchor?.target || anyAnchor?.ownerDocument?.querySelector('base[target]')?.target;
      return {
        sameTabLink: Boolean(anyAnchor?.href && !anyAnchor.hasAttribute('download') && (!target || target.toLowerCase() === '_self')),
        blankHref: blankAnchor?.href || null,
        isFileInput,
        externalProtocol,
      };
    };
    const extractStableCss = () => {
      const esc = value => (typeof CSS !== 'undefined' && typeof CSS.escape === 'function'
        ? CSS.escape(value)
        : String(value).replace(/["\\]/g, '\\$&'));
      const buildLocalSelector = (node, root) => {
        const tag = String(node.tagName || '').toLowerCase();
        const isUnique = sel => {
          try { return root.querySelectorAll(sel).length === 1; } catch { return false; }
        };
        const candidates = [];
        const testId = node.getAttribute?.('data-testid');
        if (testId) candidates.push(`[data-testid="${esc(testId)}"]`);
        const dataTest = node.getAttribute?.('data-test');
        if (dataTest) candidates.push(`[data-test="${esc(dataTest)}"]`);
        if (node.id && !/^\d/.test(node.id) && node.id.length <= 80) candidates.push(`#${esc(node.id)}`);
        const nameAttr = node.getAttribute?.('name');
        if (nameAttr) candidates.push(`${tag}[name="${esc(nameAttr)}"]`);
        const ariaLabel = node.getAttribute?.('aria-label');
        if (ariaLabel && ariaLabel.length <= 60) candidates.push(`${tag}[aria-label="${esc(ariaLabel)}"]`);
        const placeholder = node.getAttribute?.('placeholder');
        if (placeholder && placeholder.length <= 60) candidates.push(`${tag}[placeholder="${esc(placeholder)}"]`);
        return {
          selector: candidates.find(isUnique) || null,
          fieldHint: nameAttr || testId || dataTest || node.id || ariaLabel || placeholder || '',
        };
      };
      // 同源 iframe 内部选择器不能当作主文档选择器直接重放
      if (el.ownerDocument && el.ownerDocument !== document) return null;
      const rootNode = el.getRootNode?.() || document;
      if (rootNode === document) {
        const res = buildLocalSelector(el, document);
        return res.selector ? { selector: res.selector, ...(res.fieldHint ? { fieldHint: res.fieldHint.slice(0, 60) } : {}) } : null;
      }
      // Open Shadow DOM 链路：构造 host >>> inner 稳定选择器
      const parts = [];
      let curNode = el;
      let fieldHint = '';
      while (curNode) {
        const curRoot = curNode.getRootNode?.() || document;
        const local = buildLocalSelector(curNode, curRoot);
        if (!local.selector) return null;
        if (!fieldHint && local.fieldHint) fieldHint = local.fieldHint;
        parts.unshift(local.selector);
        if (curRoot === document) break;
        if (curRoot.nodeType === 11 && curRoot.host) {
          curNode = curRoot.host;
        } else {
          return null;
        }
      }
      const selector = parts.join(' >>> ');
      return selector ? { selector, ...(fieldHint ? { fieldHint: fieldHint.slice(0, 60) } : {}) } : null;
    };
    if (mode === 'clickProbe') return extractClickProbe();
    if (mode === 'stableCss') return extractStableCss();
    if (mode === 'clickProbeAndCss') {
      return { probe: extractClickProbe(), stableCss: extractStableCss() };
    }
    return null;
  } catch {
    return null;
  }
}

export function createStagehandPairedBrowser(config, signal) {
  const server = new McpServer({ name: 'paired-stagehand', version: '1.0.0' });
  const text = message => ({ content: [{ type: 'text', text: message }] });
  const visited = new Set();
  const savedScreenshots = [];
  const savedDownloads = [];
  const attemptedDownloadLinks = new Set();
  const toolTimings = [];
  const connectTimings = { nativeConnectMs: 0, gotoMs: 0, totalMs: 0 };
  let connection;
  let activeSession;
  let control;
  async function reobserve() {
    latest = undefined;
    snapshotDelta.reset();
    const snap = await takeSnapshot(activeSession.page, false, null, { forceFull: true });
    if (observedAccessGate || pendingPointApproval) throw new Error('BROWSER_CONTROL_RECONCILE_REQUIRED');
    return 'URL: ' + snap.url + '\n' + snap.formattedTree;
  }
  let latest;
  let observedAccessGate = null;
  let pendingPointApproval = null;
  let lastPageTelemetry = null;
  let pointActionGuard = null;
  if (config.enforcePointPolicy && !config.dryRun) {
    try {
      const k = openStateKernel({ env: process.env });
      let rules = [];
      try { rules = k.listPolicyRules({ domain: 'browser' }); } finally { k.close(); }
      if (rules.length > 0) {
        pointActionGuard = createPointActionGuard({ grantScope: config.grantScope ?? null, policyRules: rules });
      }
    } catch {
      pointActionGuard = null;
    }
  }
  let lastSnapshotUrl = null;
  let tail = Promise.resolve();
  let closing = false;
  let cleanup;
  let seenDialogCount = 0;
  let seenDownloadCount = 0;
  let seenFailedRequestCount = 0;
  let seenFailedRequestSeq = 0;
  let lastDialogSeq = 0;
  let seenPageErrorCount = 0;
  let seenConsoleErrorCount = 0;
  let seenLateReplyCount = 0;
  let pulseTransientSeq = 0;
  const snapshotDelta = createSnapshotDeltaTracker();
  let narrateStepSeq = 0;
  const recording = createPairedRecordingController({ config, getActiveSession: () => activeSession });
  const showCursor = () => recording.getState()?.showCursor ?? config.recordVideo?.showCursor ?? config.showCursor ?? true;
  let humanizeCtrl = null;
  let humanizeBoundPage = null;
  function getHumanize(page) {
    if (!config.humanize) return null;
    if (!humanizeCtrl || humanizeBoundPage !== page) {
      humanizeBoundPage = page;
      humanizeCtrl = createHumanizeController(page, config.humanize, {
        signal,
        getDeadlineAt: () => config.deadlineAt,
        getVisualOptions: () => {
          const recState = recording.getState();
          return {
            showCursor: showCursor(),
            showActionHud: recState ? recState.showActionHud : (config.recordVideo?.showActionHud !== false),
          };
        },
      });
    }
    return humanizeCtrl;
  }

  async function currentUrl(page) {
    return await page.evaluate(() => location.href).catch(() => page.url());
  }

  async function captureRawImage(page, { format = 'png', quality, fullPage = false, clipSelector, clip } = {}) {
    const params = {
      format,
      ...(format === 'jpeg' && quality !== undefined ? { quality } : {}),
      ...(fullPage ? { captureBeyondViewport: true } : {}),
    };
    if (clipSelector) {
      const box = await page.evaluate(measureClipSelectorInPage, {
        selector: clipSelector,
        includeScrollOffset: true,
        minSize: 1,
      });
      if (!box) throw new Error(`clipSelector "${clipSelector}" did not match a visible element.`);
      params.clip = box;
      params.captureBeyondViewport = true;
    } else if (clip) {
      const rect = normalizeClipRect(clip);
      params.clip = { x: rect.x, y: rect.y, width: rect.width, height: rect.height, scale: 1 };
    }
    const res = await capturePairedScreenshot(page, params, !recording.isActive());
    return Buffer.from(res.data, 'base64');
  }

  /**
   * 把截图压到能安全内联给模型的尺寸。
   *
   * 整页截图（长列表、无限滚动）即使 JPEG 也可能几 MB，直接塞进 MCP 响应
   * 会让模型请求失败，表现为任务莫名其妙中断。这里逐级降质量，
   * 再超就退到视口截图；仍超则明确告知调用方改看视口。
   */
  async function captureInlinePreview(page, captureOpts = {}, { fidelity = 'standard' } = {}) {
    const isHigh = fidelity === 'high';
    const maxBytes = isHigh ? HIGH_FIDELITY_INLINE_PREVIEW_BYTES : MAX_INLINE_PNG_PREVIEW_BYTES;
    const qualities = isHigh ? [85, 72, 58, 45] : [45, 30, 20];
    for (const quality of qualities) {
      const preview = await captureRawImage(page, { format: 'jpeg', quality, ...captureOpts });
      if (preview.length <= maxBytes) return preview;
    }
    if (captureOpts.fullPage && !captureOpts.clipSelector && !captureOpts.clip) {
      const viewport = await captureRawImage(page, { format: 'jpeg', quality: isHigh ? 68 : 30 });
      if (viewport.length <= maxBytes) return viewport;
    }
    // HiDPI/4K 视口（如 dpr=2, 3840px 物理像素）降质量后仍可能超内联上限；按 scale=0.5 视口降采样兜底，避免 INLINE_SCREENSHOT_TOO_LARGE
    if (!captureOpts.clipSelector && !captureOpts.clip) {
      const vp = await page.evaluate(() => ({ w: window.innerWidth || 1280, h: window.innerHeight || 800, sx: window.scrollX || 0, sy: window.scrollY || 0 })).catch(() => null);
      if (vp && vp.w > 0 && vp.h > 0) {
        const res = await capturePairedScreenshot(page, {
          format: 'jpeg',
          quality: isHigh ? 60 : 35,
          clip: { x: vp.sx, y: vp.sy, width: vp.w, height: vp.h, scale: 0.5 },
        }, !recording.isActive()).catch(() => null);
        if (res?.data) {
          const scaled = Buffer.from(res.data, 'base64');
          if (scaled.length <= maxBytes) return scaled;
        }
      }
    }
    return null;
  }

  async function savePng(page, prefix, annotations = [], captureOpts = {}) {
    const tCap = performance.now();
    const image = await captureRawImage(page, { format: 'png', ...captureOpts });
    const captureMs = Math.round(performance.now() - tCap);
    const outDir = config.screenshotDir;
    let filePath = null;
    let writeMs = 0;
    const url = await currentUrl(page);
    if (outDir) {
      const tWrite = performance.now();
      await mkdir(outDir, { recursive: true });
      const stamp = new Date().toISOString().replace(/[:.]/g, '-');
      filePath = path.join(outDir, `${prefix}-${stamp}-${randomUUID().slice(0, 6)}.png`);
      await writeFile(filePath, image);
      writeMs = Math.round(performance.now() - tWrite);
      savedScreenshots.push({
        path: filePath, url, annotations, bytes: image.length,
        ...(captureOpts.fullPage ? { fullPage: true } : {}),
        ...(captureOpts.clipSelector ? { clipSelector: captureOpts.clipSelector } : {}),
        ...(captureOpts.clip ? { clip: captureOpts.clip } : {}),
        timings: { captureMs, writeMs },
      });
    }
    return { image, filePath, url, captureMs, writeMs };
  }
  /**
   * 建立（或重建）到原生宿主的任务连接。
   *
   * 要点：连接失败**不能**被缓存。此前 `connection ??=` 会把失败态钉死，
   * 后续每一次工具调用都拿到同一个 rejected promise，直到整个任务结束——
   * 扩展只是短暂重载了、Chrome 只是卡了一下，任务就已经被判死了。
   * 现在失败即清除缓存，下一次调用重新尝试（受 connectAttempts 上限约束，
   * 避免对确实离线的浏览器无限重连）。
   */
  let connectAttempts = 0;
  async function ensureConnected() {
    if (connection) {
      try {
        const session = await connection;
        const closedWhy = session?.isTransportClosed?.();
        if (closedWhy) {
          throw new Error(`TASK_TAB_DETACHED: CDP transport closed (${closedWhy}).`);
        }
        return session.page;
      } catch (err) {
        if (config.reusedSession || /TASK_TAB_DETACHED:/.test(String(err?.message || ''))) throw err;
        connection = undefined;   // 上一次连接已经死了，允许重建
      }
    }
    if (config.reusedSession) {
      const pending = (async () => {
        const tConn = performance.now();
        const session = config.reusedSession;
        const closedWhy = session?.isTransportClosed?.();
        if (closedWhy) {
          throw new Error(`TASK_TAB_DETACHED: CDP transport closed (${closedWhy}).`);
        }
        activeSession = session;
        // 复用既有常驻 Tab 时对齐诊断游标，避免把上一轮历史错误/弹窗/下载当作本轮新事件重复注入提示
        if (session.getDiagnostics) {
          const priorDiag = await session.getDiagnostics().catch(() => null);
          if (priorDiag) {
            seenDialogCount = Array.isArray(priorDiag.dialogs) ? priorDiag.dialogs.length : 0;
            seenDownloadCount = Array.isArray(priorDiag.downloads) ? priorDiag.downloads.length : 0;
            seenFailedRequestCount = Number(priorDiag.failedRequestTotal) || (Array.isArray(priorDiag.failedRequests) ? priorDiag.failedRequests.length : 0);
            seenFailedRequestSeq = Number(priorDiag.eventSeq) || 0;
            lastDialogSeq = Number(priorDiag.dialogState?.dialogSeq) || 0;
            seenPageErrorCount = Array.isArray(priorDiag.pageErrors) ? priorDiag.pageErrors.length : 0;
            seenConsoleErrorCount = Array.isArray(priorDiag.consoleErrors) ? priorDiag.consoleErrors.length : 0;
            seenLateReplyCount = Array.isArray(priorDiag.lateReplies) ? priorDiag.lateReplies.length : 0;
          }
        }
        const effectiveConnectViewport = applyRecordingViewportDpr(config.viewport, config.recordVideo);
        if (effectiveConnectViewport) await applyViewport(session.page, effectiveConnectViewport);
        if (config.colorScheme) {
          await session.page.sendCDP('Emulation.setEmulatedMedia', {
            features: [{ name: 'prefers-color-scheme', value: config.colorScheme }],
          }).catch(() => {});
        }
        const liveUrl = await currentUrl(session.page);
        let gotoMs = 0;
        if (config.explicitStartUrl && !isSameNavigationUrl(config.explicitStartUrl, liveUrl)) {
          assertAllowedPage(config.explicitStartUrl);
          const tGoto = performance.now();
          await navigateWithHealing(session.page, config.explicitStartUrl, {
            timeoutMs: 35_000,
            readState: () => session.page.evaluate(STANDARD_PROBE),
          });
          gotoMs = Math.round(performance.now() - tGoto);
        } else {
          assertAllowedPage(liveUrl);
        }
        connectTimings.nativeConnectMs = 0;
        connectTimings.gotoMs = gotoMs;
        connectTimings.totalMs = Math.round(performance.now() - tConn);
        connectTimings.reusedSession = true;
        return session;
      })();
      connection = pending;
      try {
        const session = await pending;
        activeSession = session;
        return session.page;
      } catch (error) {
        if (connection === pending) connection = undefined;
        throw error;
      }
    }
    if (connectAttempts >= 3) {
      throw new Error('AAP Stagehand is offline. Open the paired Chrome Profile and retry.');
    }
    connectAttempts += 1;
    const pending = (async () => {
      const tConn = performance.now();
      const options = { signal: AbortSignal.any([signal, AbortSignal.timeout(30_000)]) };
      const effectiveConnectViewport = applyRecordingViewportDpr(config.viewport, config.recordVideo);
      const baseConnectConfig = effectiveConnectViewport && effectiveConnectViewport !== config.viewport
        ? { ...config, viewport: effectiveConnectViewport }
        : config;
      const session = await connectStagehandNative(
        { ...baseConnectConfig, enableStandbyTab: process.env.AAP_BROWSER_STANDBY_TAB !== '0' },
        options,
      );
      connectTimings.nativeConnectMs = Math.round(performance.now() - tConn);
      try {
        if (config.attachTab) {
          const liveUrl = (await currentUrl(session.page)) || session.attachedTab?.url || session.page.url();
          assertAttachTabStartUrlCompatible(liveUrl, config.explicitStartUrl, session.attachedTab?.tabId ?? config.attachedTabMeta?.tabId);
          assertAllowedPage(liveUrl);
          visited.add(liveUrl);
          connectTimings.gotoMs = 0;
          connectTimings.totalMs = Math.round(performance.now() - tConn);
          connectTimings.attachedExistingTab = true;
          activeSession = session;
          return session;
        }
        assertAllowedPage(config.startUrl);
        const tGoto = performance.now();
        // 超时后先回读页面真实状态：真实压测里约 3% 的导航会卡在"页面早就好了、
        // 完成信号却没来"，直接判失败会让调用方白白重试一次完整连接。
        await navigateWithHealing(session.page, config.startUrl, {
          timeoutMs: 35_000,
          readState: () => session.page.evaluate(STANDARD_PROBE),
        });
        connectTimings.gotoMs = Math.round(performance.now() - tGoto);
        connectTimings.totalMs = Math.round(performance.now() - tConn);
        activeSession = session;
        return session;
      } catch (error) {
        await session.finish();
        throw error;
      }
    })();
    connection = pending;
    try {
      const session = await pending;
      activeSession = session;
      return session.page;
    } catch (error) {
      if (connection === pending) connection = undefined;
      throw error;
    }
  }

  async function formatRecentSideEvents() {
    if (!activeSession?.getDiagnostics) return '';
    const diag = await activeSession.getDiagnostics().catch(() => null);
    if (!diag) return '';
    const lines = [];
    if (Array.isArray(diag.dialogs) && diag.dialogs.length > seenDialogCount) {
      for (const d of diag.dialogs.slice(seenDialogCount)) {
        lines.push(`[Native Dialog handled: ${d.type}("${d.message}") -> ${d.handledAction}${d.promptText !== undefined ? ` promptText="${d.promptText}"` : ''}]`);
      }
      seenDialogCount = diag.dialogs.length;
    }
    if (Array.isArray(diag.downloads) && diag.downloads.length > seenDownloadCount) {
      for (const dl of diag.downloads.slice(seenDownloadCount)) {
        lines.push(`[Download observed: filename="${dl.suggestedFilename}" state=${dl.state} url=${dl.url}]`);
      }
      seenDownloadCount = diag.downloads.length;
    }
    const failedList = Array.isArray(diag.recentFailedRequests)
      ? diag.recentFailedRequests.filter(req => (req.eventSeq ?? 0) > seenFailedRequestSeq)
      : (Array.isArray(diag.failedRequests) ? diag.failedRequests.slice(seenFailedRequestCount) : []);
    if (failedList.length > 0) {
      for (const req of failedList.slice(0, 4)) {
        const statusPart = req.status ? `HTTP ${req.status}` : (req.errorText || 'network error');
        lines.push(`[NEW FAILED REQUEST: ${statusPart} ${req.url || ''}]`.trim());
      }
      const maxSeq = failedList.reduce((max, r) => Math.max(max, Number(r.eventSeq) || 0), seenFailedRequestSeq);
      seenFailedRequestSeq = maxSeq;
      seenFailedRequestCount = Number(diag.failedRequestTotal) || diag.failedRequests?.length || seenFailedRequestCount;
    }
    if (diag.dialogState?.dialogSeq > lastDialogSeq) {
      lastDialogSeq = diag.dialogState.dialogSeq;
    }
    if (Array.isArray(diag.pageErrors) && diag.pageErrors.length > seenPageErrorCount) {
      for (const pe of diag.pageErrors.slice(seenPageErrorCount).slice(0, 3)) {
        lines.push(`[NEW PAGE ERROR: ${String(pe.text || pe).slice(0, 180)}]`);
      }
      seenPageErrorCount = diag.pageErrors.length;
    }
    if (Array.isArray(diag.consoleErrors) && diag.consoleErrors.length > seenConsoleErrorCount) {
      for (const ce of diag.consoleErrors.slice(seenConsoleErrorCount).slice(0, 3)) {
        lines.push(`[NEW CONSOLE ERROR: ${String(ce.text || ce).slice(0, 180)}]`);
      }
      seenConsoleErrorCount = diag.consoleErrors.length;
    }
    // 之前超时的命令可能在宿主放弃等待之后才真正落到页面上。必须让 Agent 知道，
    // 否则它会以为没生效而重做一遍 —— 重复点击/重复提交正是最难挽回的事故。
    if (Array.isArray(diag.lateReplies) && diag.lateReplies.length > 0) {
      if (diag.lateReplies.length < seenLateReplyCount) {
        seenLateReplyCount = 0;
      }
      if (diag.lateReplies.length > seenLateReplyCount) {
        for (const late of diag.lateReplies.slice(seenLateReplyCount)) {
          lines.push(late.ok
            ? `[Late command completed after timeout: ${late.method ?? late.op}. The page may already reflect this action — re-read the page before retrying it.]`
            : `[Late command failed after timeout: ${late.method ?? late.op} (${late.error ?? 'unknown'}). It is safe to retry.]`);
        }
        seenLateReplyCount = diag.lateReplies.length;
      }
    } else if (seenLateReplyCount > 0) {
      seenLateReplyCount = 0;
    }
    return lines.length ? lines.join('\n') + '\n' : '';
  }

  function handle(operation, name) {
    return input => {
      const run = async (guardCtx = {}) => {
        const dispatch = createDispatchState({ priorDispatched: Boolean(guardCtx?.priorDispatched) });
        const preserveBatchPayload = name === 'batch';
        try {
          if (closing) throw new Error('Browser session closed.');
          signal.throwIfAborted();
          const page = await ensureConnected();
          await control?.check();
          const preUrl = await currentUrl(page);
          assertAllowedPage(preUrl);
          let postUrl;
          const setPostUrl = value => { if (typeof value === 'string' && value) postUrl = value; };
          const result = await operation(page, input, { preUrl, setPostUrl, dispatch });
          assertAllowedPage(postUrl ?? await currentUrl(page));
          if (preserveBatchPayload || (result?.structuredContent && Object.hasOwn(result.structuredContent, 'effect'))) {
            return result;
          }
          return attachDispatchReceiptToResult(result, dispatch);
        } catch (error) {
          if (dispatch.wasDispatched()) control?.uncertain();
          if (!dispatch.wasDispatched()) {
            dispatch.markRejectedBeforeDispatch(String(error?.message || error || 'error').slice(0, 120));
          }
          const errRes = { ...text(String(error.message || error)), isError: true };
          return preserveBatchPayload ? errRes : attachDispatchReceiptToResult(errRes, dispatch);
        }
      };
      const response = tail.then(() => config.guard ? config.guard.callTool(name, input, run, signal) : run());
      tail = response.catch(() => {});
      return response;
    };
  }

  server.registerTool('snapshot', {
    description: 'Read the authorized page and hydrate element IDs. Set full: true to include navigation and other content outside the main area.',
    inputSchema: { full: z.boolean().optional() },
  }, handle(async (page, { full = false }, { preUrl, setPostUrl }) => {
    const snap = await takeSnapshot(page, full, preUrl);
    setPostUrl(snap.url);
    toolTimings.push({ tool: 'snapshot', totalMs: snap.ms, snapshotChars: snap.formattedTree.length });
    return text(`${budgetWarningPrefix()}URL: ${snap.url}\n\n${snap.formattedTree}`);
  }, 'snapshot'));

  if (config.allowBatch && !config.enforcePointPolicy) {
    server.registerTool('batch', {
      description: 'Execute ordered HTTP(S) steps in one call, using unique CSS selectors grounded in the current task. Supports click, fill, select and verified text reads. Stops at the first error.',
      inputSchema: { steps: browserBatchSteps },
    }, handle(async (page, { steps }, { preUrl, setPostUrl }) => {
      const started = performance.now();
      const batchBudgetMs = config.humanize ? 25_000 : 5_000;
      const batchSignal = AbortSignal.any([signal, AbortSignal.timeout(batchBudgetMs)]);
      const hasWriteSteps = steps.some(step => step.op !== 'read');
      try {
        const result = await runBrowserBatch(page, steps, preUrl, batchSignal, {
          session: activeSession,
          humanize: getHumanize(page),
          showCursor: showCursor(),
          recording,
          onStep: async ({ stepIndex, step, ok, durationMs, targeting, text: readText, error }) => {
            await config.trace?.record('batch_step', {
              step: stepIndex,
              op: step.op,
              ok,
              ...(typeof durationMs === 'number' ? { durationMs } : {}),
              ...(targeting ? { targeting } : {}),
              stepSpec: {
                op: step.op,
                selector: step.selector,
                ...(step.waitForNavigation ? { waitForNavigation: true } : {}),
                ...(step.op === 'read' && step.text !== undefined ? { text: step.text } : {}),
              },
              ...(step.op === 'fill' || step.op === 'select' ? { hasValue: true } : {}),
              ...(typeof readText === 'string' ? { readText: readText.slice(0, 120) } : {}),
              ...(error ? { error: String(error).slice(0, 200) } : {}),
            }).catch(() => {});
          },
        });
        // 仅当 batch 发生跨文档导航时才清空 latest；同文档写后保留 latest，
        // 由后续 run({ actions }) 的实时 describe(element)===expected 身份核验精准拦截实际变动元素，避免无谓的 Snapshot is missing or stale 往返。
        if (hasWriteSteps && !isSameDocumentUrl(preUrl, result.url)) latest = undefined;
        setPostUrl(result.url);
        const cleanPost = sanitizeReplayUrl(result.url);
        if (cleanPost) await config.trace?.record('page_navigated', { url: cleanPost }).catch(() => {});
        return text(JSON.stringify(result));
      } catch (error) {
        if (error.dispatchUncertain || error.batch?.effect === 'unknown') control?.uncertain();
        if (!error.batch) throw error;
        // 仅当至少派发过写动作且跨文档变化时作废旧快照；同文档保留 latest，由下次 run 的目标身份守卫精准核验
        if (hasWriteSteps && error.batch.effect !== 'not_dispatched' && !isSameDocumentUrl(preUrl, await currentUrl(page).catch(() => preUrl))) {
          latest = undefined;
        }
        const observed = error.batch.effect === 'unknown' && !error.dispatchUncertain && !signal.aborted
          ? await takeSnapshot(page).catch(() => null) : null;
        if (observed) setPostUrl(observed.url);
        const uncertain = Boolean(error.dispatchUncertain || (error.batch.effect === 'unknown' && !observed));
        const result = text(JSON.stringify({
          error: error.message, ...error.batch,
          ...(!error.dispatchUncertain && { next: 'Inspect the failed step on the current page before continuing. If the CSS selector was missing, ambiguous, or blocked, stop guessing selectors and use run({ actions }) with snapshot [id]s instead. For select steps, query the options for their actual values. Do not repeat completed steps.' }),
        }) + (observed ? '\n\n' + observed.formattedTree : ''));
        return {
          ...result,
          structuredContent: { ...error.batch, dispatchUncertain: uncertain },
          isError: true,
        };
      } finally {
        toolTimings.push({ tool: 'batch', count: steps.length, totalMs: Math.round(performance.now() - started) });
      }
    }, 'batch'));
  }

  server.registerTool('query', {
    description: 'Strictly read-only DOM & computed style query by CSS selector (supports optional Shadow DOM pierce). Returns text, href, className, title, ariaLabel, value, checked, disabled, dataset, bounding rect, and optional full CSS box-model/typography/layout metrics for UI design fidelity QA.',
    inputSchema: {
      selector: z.string().trim().min(1).max(300).describe('CSS selector to inspect'),
      limit: z.number().int().min(1).max(50).optional().describe('Max elements to return (default 30)'),
      includeShadow: z.boolean().optional().describe('Also search open Shadow DOM roots (default false)'),
      includeStyles: z.boolean().optional().describe('Include detailed CSS box model (margin/padding/borderRadius/width/height), typography (fontSize/fontWeight/lineHeight/fontFamily), and layout (display/position/zIndex/opacity/overflow) metrics (default false)'),
    },
  }, handle(async (page, { selector, limit = 30, includeShadow = false, includeStyles = false }, { setPostUrl }) => {
    const t0 = performance.now();
    const { href, matches } = await page.evaluate(({ sel, max, pierce, withStyles }) => {
      const found = [];
      const collect = root => {
        if (found.length >= max) return;
        try {
          for (const el of root.querySelectorAll(sel)) {
            if (found.length >= max) break;
            found.push(el);
          }
        } catch {}
        if (pierce && found.length < max) {
          for (const el of root.querySelectorAll('*')) {
            if (el.shadowRoot) collect(el.shadowRoot);
            if (found.length >= max) break;
          }
        }
      };
      collect(document);
      const parseRgba = str => {
        if (typeof str !== 'string') return null;
        const m = /^rgba?\(\s*([\d.]+)\s*[,\s]\s*([\d.]+)\s*[,\s]\s*([\d.]+)(?:\s*[,/]\s*([\d.]+%?))?\s*\)$/i.exec(str.trim());
        if (!m) return null;
        let a = 1;
        if (m[4] !== undefined) a = m[4].endsWith('%') ? Number(m[4].slice(0, -1)) / 100 : Number(m[4]);
        return { r: Number(m[1]), g: Number(m[2]), b: Number(m[3]), a: Math.max(0, Math.min(1, Number.isFinite(a) ? a : 1)) };
      };
      const composite = (fg, bg) => {
        const a = fg.a + bg.a * (1 - fg.a);
        if (a <= 0) return { r: 255, g: 255, b: 255, a: 1 };
        return {
          r: Math.round((fg.r * fg.a + bg.r * bg.a * (1 - fg.a)) / a),
          g: Math.round((fg.g * fg.a + bg.g * bg.a * (1 - fg.a)) / a),
          b: Math.round((fg.b * fg.a + bg.b * bg.a * (1 - fg.a)) / a),
          a,
        };
      };
      const contrast = (c1, c2) => {
        const lin = ch => { const s = ch / 255; return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4); };
        const l1 = 0.2126 * lin(c1.r) + 0.7152 * lin(c1.g) + 0.0722 * lin(c1.b);
        const l2 = 0.2126 * lin(c2.r) + 0.7152 * lin(c2.g) + 0.0722 * lin(c2.b);
        return Math.round(((Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05)) * 100) / 100;
      };
      const effectiveBgOf = el => {
        const chain = [];
        let cur = el;
        while (cur && cur.nodeType === 1) {
          const bg = parseRgba(window.getComputedStyle(cur).backgroundColor);
          if (bg && bg.a > 0) chain.push(bg);
          if (bg && bg.a >= 0.999) break;
          cur = cur.parentElement;
        }
        const prefersDark = window.matchMedia?.('(prefers-color-scheme: dark)')?.matches;
        let base = prefersDark ? { r: 18, g: 18, b: 18, a: 1 } : { r: 255, g: 255, b: 255, a: 1 };
        for (let i = chain.length - 1; i >= 0; i -= 1) base = composite(chain[i], base);
        return base;
      };
      return {
        href: location.href,
        matches: found.map(el => {
        const r = el.getBoundingClientRect();
        const style = window.getComputedStyle(el);
        const dataset = el instanceof HTMLElement && el.dataset && Object.keys(el.dataset).length > 0
          ? Object.fromEntries(Object.entries(el.dataset).slice(0, 8))
          : undefined;
        const fgColor = parseRgba(style.color);
        const effBg = fgColor ? effectiveBgOf(el) : null;
        const effFg = fgColor && effBg ? (fgColor.a < 0.999 ? composite(fgColor, effBg) : fgColor) : null;
        const contrastRatio = effFg && effBg ? contrast(effFg, effBg) : undefined;
        return {
          tag: el.tagName.toLowerCase(),
          text: (el.innerText || el.textContent || '').replace(/\s+/g, ' ').trim().slice(0, 240),
          ...(el instanceof HTMLAnchorElement && el.href ? { href: el.href } : {}),
          ...(typeof el.className === 'string' && el.className.trim() ? { className: el.className.trim().slice(0, 160) } : {}),
          ...(el.getAttribute('title') ? { title: el.getAttribute('title').slice(0, 120) } : {}),
          ...(el.getAttribute('aria-label') ? { ariaLabel: el.getAttribute('aria-label').slice(0, 120) } : {}),
          ...('value' in el && typeof el.value === 'string' && el.value ? { value: el.value.slice(0, 160) } : {}),
          ...('checked' in el && typeof el.checked === 'boolean' ? { checked: el.checked } : {}),
          ...('disabled' in el && typeof el.disabled === 'boolean' ? { disabled: el.disabled } : {}),
          ...(dataset ? { dataset } : {}),
          overflowX: el.scrollWidth > el.clientWidth + 1,
          overflowY: el.scrollHeight > el.clientHeight + 1,
          rect: { x: Math.round(r.x), y: Math.round(r.y), width: Math.round(r.width), height: Math.round(r.height) },
          color: style.color,
          backgroundColor: style.backgroundColor,
          ...(effBg ? { effectiveBackgroundColor: `rgb(${effBg.r}, ${effBg.g}, ${effBg.b})` } : {}),
          ...(contrastRatio !== undefined ? { contrastRatio } : {}),
          ...(withStyles ? {
            styles: {
              margin: `${style.marginTop} ${style.marginRight} ${style.marginBottom} ${style.marginLeft}`,
              padding: `${style.paddingTop} ${style.paddingRight} ${style.paddingBottom} ${style.paddingLeft}`,
              borderWidth: style.borderTopWidth,
              borderRadius: style.borderRadius,
              fontSize: style.fontSize,
              fontWeight: style.fontWeight,
              lineHeight: style.lineHeight,
              fontFamily: style.fontFamily.slice(0, 80),
              display: style.display,
              position: style.position,
              zIndex: style.zIndex,
              opacity: style.opacity,
            },
          } : {}),
        };
      }),
      };
    }, { sel: selector, max: limit, pierce: includeShadow, withStyles: includeStyles });
    setPostUrl(href);
    toolTimings.push({ tool: 'query', totalMs: Math.round(performance.now() - t0), count: matches.length });
    if (matches.length > 0 && selector && !includeShadow) {
      await config.trace?.record('replayable_step', {
        op: 'extract',
        selector,
        limit,
        itemsCount: matches.length,
        ok: true,
      }).catch(() => {});
    }
    return text(JSON.stringify({ url: href || page.url(), count: matches.length, matches }));
  }, 'query'));

  const auditMatrixEntrySchema = z.strictObject({
    label: z.string().trim().min(1).max(60).optional(),
    viewport: z.strictObject({
      width: z.number().int().min(320).max(3840),
      height: z.number().int().min(320).max(2160),
      deviceScaleFactor: z.number().min(1).max(4).optional(),
      mobile: z.boolean().optional(),
      mobilePlatform: z.enum(['android', 'ios']).optional(),
    }).optional(),
    colorScheme: z.enum(['light', 'dark', 'no-preference']).optional(),
  });

  server.registerTool('audit', {
    description: 'Strictly read-only full-page frontend QA & design-token audit across the top document, Open Shadow DOM, and same-origin iframes: scans document/iframe/element overflow, clipped text, geometric overlaps & hit-test interactive occlusions, broken/distorted images, alpha-composited WCAG contrast issues, accessibility issues, and spacing/font/color/alignment design-token consistency. Optionally pass matrix to scan multiple viewports and light/dark themes in one shot (auto-restores original env).',
    inputSchema: {
      scopeSelector: z.string().trim().min(1).max(300).optional().describe('Optional CSS selector to limit the audit to a specific container.'),
      includeDesignTokens: z.boolean().optional().describe('Include typography/color/radius/spacing histograms, off-grid spacing, and sibling alignment drifts (default true).'),
      includeShadow: z.boolean().optional().describe('Traverse Open Shadow DOM trees during audit (default true).'),
      includeIframes: z.boolean().optional().describe('Traverse same-origin iframes during audit (default true).'),
      maxIssuesPerCategory: z.number().int().min(5).max(50).optional().describe('Maximum issues returned per category (default 20).'),
      matrix: z.array(auditMatrixEntrySchema).max(6).optional().describe('Optional multi-environment matrix [{ label?, viewport?, colorScheme? }] to audit in one call and auto-restore.'),
    },
  }, handle(async (page, { scopeSelector, includeDesignTokens = true, includeShadow = true, includeIframes = true, maxIssuesPerCategory = 20, matrix } = {}, { setPostUrl }) => {
    const t0 = performance.now();
    const report = await runMultiEnvFrontendAudit(page, {
      ...(scopeSelector ? { scopeSelector } : {}),
      includeDesignTokens,
      includeShadow,
      includeIframes,
      maxIssuesPerCategory,
      ...(Array.isArray(matrix) && matrix.length > 0 ? { matrix } : {}),
      restoreViewport: currentViewport(page) ?? null,
      restoreColorScheme: config.colorScheme ?? null,
    });
    if (report?.error) throw new Error(report.error);
    if (report?.url) setPostUrl(report.url);
    const diag = activeSession?.getDiagnostics ? await activeSession.getDiagnostics().catch(() => null) : null;
    if (diag) {
      const repeatedEndpoints = Array.isArray(diag.performance?.repeatedEndpoints) ? diag.performance.repeatedEndpoints : [];
      const slowRequests = Array.isArray(diag.performance?.slowRequests) ? diag.performance.slowRequests : [];
      report.runtimeContract = {
        failedRequestsCount: Array.isArray(diag.failedRequests) ? diag.failedRequests.length : 0,
        failedRequests: Array.isArray(diag.failedRequests) ? diag.failedRequests.slice(-8) : [],
        pageErrorsCount: Array.isArray(diag.pageErrors) ? diag.pageErrors.length : 0,
        pageErrors: Array.isArray(diag.pageErrors) ? diag.pageErrors.slice(-5) : [],
        consoleErrorsCount: Array.isArray(diag.consoleErrors) ? diag.consoleErrors.length : 0,
        consoleErrors: Array.isArray(diag.consoleErrors) ? diag.consoleErrors.slice(-5) : [],
        clsScore: report?.summary?.clsScore ?? 0,
        clsShiftCount: report?.summary?.clsShiftCount ?? 0,
        repeatedEndpointsCount: repeatedEndpoints.length,
        ...(repeatedEndpoints.length > 0 ? { repeatedEndpoints: repeatedEndpoints.slice(0, 6) } : {}),
        slowRequestsCount: slowRequests.length,
        ...(slowRequests.length > 0 ? { slowRequests: slowRequests.slice(0, 5) } : {}),
      };
    }
    toolTimings.push({
      tool: 'audit',
      totalMs: Math.round(performance.now() - t0),
      inspectedNodes: report?.inspectedNodes ?? 0,
      ...(Array.isArray(matrix) && matrix.length > 0 ? { matrixCount: matrix.length } : {}),
    });
    return text(JSON.stringify(report));
  }, 'audit'));
  server.registerTool('diagnostics', {
    description: 'Strictly read-only runtime diagnostics for the current browser task: consoleErrors, pageErrors, failedRequests (HTTP >= 400 or network failure), handled native dialogs, observed file downloads, captured mock requests, and WebSocket frames.',
    inputSchema: {},
  }, handle(async () => {
    const t0 = performance.now();
    const diag = activeSession?.getDiagnostics
      ? await activeSession.getDiagnostics()
      : { consoleErrors: [], pageErrors: [], failedRequests: [], dialogs: [], downloads: [], capturedRequests: [], webSocketFrames: [] };
    toolTimings.push({ tool: 'diagnostics', totalMs: Math.round(performance.now() - t0) });
    return text(JSON.stringify(diag));
  }, 'diagnostics'));

  registerPairedDevtoolsTool({ server, handle, config, currentUrl, toolTimings, text });

  server.registerTool('screenshot', {
    description: 'Capture the current authorized task tab. Supports fullPage: true for full scrollable page screenshots, clipSelector for element-only screenshots, clip ({x,y,width,height}) for custom region screenshots, fidelity: "high" for crisp UI/aesthetic review previews, and grid: true to overlay a temporary pixel coordinate ruler for Canvas/SVG pointer coordinates. Set save: true to save a lossless PNG for the caller.',
    inputSchema: {
      save: z.boolean().optional().describe('Save a lossless PNG to disk and attach it to the task output.'),
      fullPage: z.boolean().optional().describe('Capture the full scrollable page beyond the viewport (default false).'),
      clipSelector: z.string().trim().min(1).max(300).optional().describe('Optional CSS selector to capture only that element bounding box.'),
      clip: z.strictObject({
        x: z.number().min(0),
        y: z.number().min(0),
        width: z.number().min(16),
        height: z.number().min(16),
      }).optional().describe('Optional custom viewport pixel region {x, y, width, height} to crop.'),
      fidelity: z.enum(['standard', 'high']).optional().describe('Inline visual preview clarity: standard (fast compact JPEG) or high (crisp PNG / high-quality JPEG for UI & aesthetic QA). Defaults to task visualFidelity.'),
      grid: z.boolean().optional().describe('Overlay a temporary pixel coordinate ruler grid before capturing (automatically cleared after capture) to assist pointer_click/pointer_drag on Canvas/SVG.'),
      gridStep: z.number().int().min(40).max(400).optional().describe('Grid spacing in CSS pixels when grid=true (default 100).'),
      finishAnswer: z.string().trim().min(1).max(2000).optional().describe('Optional final answer when saving a screenshot directly satisfies the entire goal; skips extra model round-trips via localFinish.'),
    },
  }, handle(async (page, { save = false, fullPage = false, clipSelector, clip, fidelity, grid = false, gridStep = 100, finishAnswer } = {}, { setPostUrl }) => {
    const t0 = performance.now();
    const effectiveFidelity = fidelity || config.visualFidelity || 'standard';
    const maxPreviewBytes = effectiveFidelity === 'high' ? HIGH_FIDELITY_INLINE_PREVIEW_BYTES : MAX_INLINE_PNG_PREVIEW_BYTES;
    const captureOpts = { fullPage, ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}) };
    let gridMeta = null;
    if (grid) {
      gridMeta = await page.evaluate(renderCoordinateGridInPage, { containerId: COORD_GRID_CONTAINER_ID, step: gridStep }).catch(() => null);
    }
    try {
      if (save && config.screenshotDir) {
        const { image, filePath, url: savedUrl, captureMs, writeMs } = await savePng(page, fullPage ? 'fullpage' : (clipSelector || clip) ? 'clip' : 'capture', [], captureOpts);
        setPostUrl(savedUrl);
        let previewBytes = image;
        let previewMime = 'image/png';
        let previewMs = 0;
        if (image.length > maxPreviewBytes) {
          const tPreview = performance.now();
          previewBytes = await transcodePngBufferToJpeg(image, { maxBytes: maxPreviewBytes }).catch(() => null);
          previewMime = 'image/jpeg';
          previewMs = Math.round(performance.now() - tPreview);
        }
        toolTimings.push({
          tool: 'screenshot', save: true, fullPage, fidelity: effectiveFidelity, ...(grid ? { grid: true } : {}), ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}),
          totalMs: Math.round(performance.now() - t0), captureMs, writeMs, previewMs,
        });
        const localFinish = finishAnswer && !config.hasWriteGate && !config.operation
          ? { completed: true, answer: finishAnswer, sources: [savedUrl] }
          : null;
        return {
          content: [
            { type: 'text', text: JSON.stringify({
              saved: filePath, url: savedUrl, fullPage,
              ...(effectiveFidelity === 'high' ? { fidelity: 'high' } : {}),
              ...(grid ? { grid: true, gridStep, ...(gridMeta ? { gridMeta } : {}) } : {}),
              ...(clipSelector && { clipSelector }), ...(clip && { clip }),
              ...(!previewBytes && { previewUnavailable: true }),
            }) },
            ...(previewBytes ? [{ type: 'image', mimeType: previewMime, data: previewBytes.toString('base64') }] : []),
          ],
          ...(localFinish ? { structuredContent: { localFinish } } : {}),
        };
      }
      const image = await captureInlinePreview(page, captureOpts, { fidelity: effectiveFidelity });
      if (!image) throw new Error('INLINE_SCREENSHOT_TOO_LARGE: Clip to a smaller region or use save: true to get the PNG path.');
      toolTimings.push({ tool: 'screenshot', save: false, fullPage, fidelity: effectiveFidelity, ...(grid ? { grid: true } : {}), ...(clipSelector ? { clipSelector } : {}), ...(clip ? { clip } : {}), totalMs: Math.round(performance.now() - t0) });
      return {
        content: [
          ...(grid && gridMeta ? [{ type: 'text', text: JSON.stringify({ grid: true, gridStep, gridMeta }) }] : []),
          { type: 'image', mimeType: 'image/jpeg', data: image.toString('base64') },
        ],
      };
    } finally {
      if (grid) {
        await page.evaluate(clearCoordinateGridInPage, COORD_GRID_CONTAINER_ID).catch(() => {});
      }
    }
  }, 'screenshot'));

  registerPairedRecordingTool({ server, handle, recording, toolTimings, text });

  const annotationItemSchema = z.object({
    id: z.string().min(1).max(60).optional().describe('Bracketed Stagehand element ID from the latest snapshot'),
    selector: z.string().trim().min(1).max(300).optional().describe('CSS selector of the element to highlight and label'),
    box: z.object({
      x: z.number(),
      y: z.number(),
      width: z.number().positive(),
      height: z.number().positive(),
    }).optional().describe('Fallback viewport bounding box when no snapshot ID or selector fits'),
    label: z.string().trim().min(1).max(120).describe('Short UI review / bug note shown next to the highlight'),
    severity: z.enum(['bug', 'warning', 'ok', 'info']).optional().describe('Color style: bug (red), warning (orange), ok (green), info (blue)'),
  });

  server.registerTool('annotate', {
    description: 'Draw numbered bounding boxes and auto-avoiding labels on the page for UI review / bug reporting, capture a lossless PNG screenshot (viewport or fullPage), and clean up the overlay automatically.',
    inputSchema: {
      items: z.array(annotationItemSchema).min(0).max(20).optional().describe('Elements or boxes to highlight and label'),
      capture: z.boolean().optional().describe('Capture and save a lossless PNG after drawing annotations. Defaults to true.'),
      fullPage: z.boolean().optional().describe('Render annotations in document coordinates and capture a full-page annotated PNG (default false).'),
      spotlight: z.boolean().optional().describe('Dim non-annotated page regions with a translucent spotlight veil to draw focus to annotated issues (default false).'),
      keepOverlay: z.boolean().optional().describe('Keep the visual overlay on the page after capture (useful with keepOpen: true). Defaults to false.'),
      clearOnly: z.boolean().optional().describe('Remove any existing annotations without drawing new ones.'),
    },
  }, handle(async (page, { items = [], capture = true, fullPage = false, spotlight = false, keepOverlay = false, clearOnly = false } = {}, { preUrl }) => {
    if (clearOnly) {
      await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID);
      return text('Cleared page annotations.');
    }
    if (items.length === 0) throw new Error('Provide at least one annotation item, or set clearOnly: true.');
    const resolved = items.map(item => {
      const severity = item.severity ?? 'bug';
      if (item.id) {
        const id = normalizeSnapshotId(item.id);
        const xpath = latest?.url === preUrl && Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
        if (!xpath) throw new Error(`Snapshot ID "${item.id}" is missing or stale. Take a new snapshot first.`);
        return { xpath, label: item.label, severity };
      }
      if (item.selector) return { selector: item.selector, label: item.label, severity };
      if (item.box) return { box: item.box, label: item.label, severity };
      throw new Error('Each annotation item must include either id or box.');
    });

    const t0 = performance.now();
    const tOverlay = performance.now();
    const rendered = await page.evaluate(renderAnnotationsInPage, {
      containerId: ANNOTATE_CONTAINER_ID,
      items: resolved,
      styles: SEVERITY_STYLES,
      fullPage,
      spotlight,
    });
    const placed = Array.isArray(rendered) ? rendered : (rendered?.placed || []);
    const missing = Array.isArray(rendered?.missing) ? rendered.missing : [];
    const overlayMs = Math.round(performance.now() - tOverlay);
    if (!placed.length) {
      await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
      const missingSummary = missing.length
        ? ` Missing targets: ${missing.map(item => `#${item.index}${item.label ? ` ${item.label}` : ''} (${item.reason})`).join(', ')}.`
        : '';
      throw new Error(`No annotation targets were visible in the viewport.${missingSummary}`);
    }

    let captureMs = 0;
    let writeMs = 0;
    let cleanupMs = 0;
    try {
      if (!capture) {
        toolTimings.push({ tool: 'annotate', count: placed.length, totalMs: Math.round(performance.now() - t0), overlayMs });
        return text(JSON.stringify({ annotated: placed, ...(missing.length ? { missing } : {}) }));
      }
      const saved = await savePng(page, fullPage ? 'annotated-fullpage' : 'annotated', placed, fullPage ? { fullPage: true } : {});
      captureMs = saved.captureMs;
      writeMs = saved.writeMs;
      const maxPreviewBytes = config.visualFidelity === 'high' ? HIGH_FIDELITY_INLINE_PREVIEW_BYTES : MAX_INLINE_PNG_PREVIEW_BYTES;
      const preview = saved.image.length <= maxPreviewBytes;
      const receipt = text(JSON.stringify({
        annotated: placed, screenshotPath: saved.filePath, url: page.url(),
        ...(missing.length ? { missing } : {}),
        ...(fullPage ? { fullPage: true } : {}),
        ...(spotlight ? { spotlight: true } : {}),
        ...(!preview && { previewUnavailable: true }),
      }));
      if (preview) receipt.content.push({ type: 'image', mimeType: 'image/png', data: saved.image.toString('base64') });
      return receipt;
    } finally {
      if (!keepOverlay) {
        const tClean = performance.now();
        await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
        cleanupMs = Math.round(performance.now() - tClean);
      }
      if (capture) {
        toolTimings.push({
          tool: 'annotate',
          count: placed.length,
          ...(fullPage ? { fullPage: true } : {}),
          totalMs: Math.round(performance.now() - t0),
          overlayMs,
          captureMs,
          writeMs,
          cleanupMs,
        });
      }
    }
  }, 'annotate'));
  async function takeSnapshot(page, full = false, knownUrl = null, { allowDelta = false, forceFull = false } = {}) {
    const t0 = performance.now();
    // 启动阶段的真实竞态：任务刚创建、页面还在导航时采集快照，
    // 文档会在采集过程中被替换，于是每次都在 786ms 左右抛 SNAPSHOT_CHANGED，
    // 整条任务还没做任何动作就失败了（compress 后表现为笼统的
    // BROWSER_EXECUTION_FAILED，看不出真实原因）。
    // 这里等页面稳定后重试一次：这是一次读操作，重试没有任何副作用。
    for (let attempt = 0; ; attempt += 1) {
      try {
        // 重试时必须丢弃已过期的 knownUrl，重新读取导航稳定后的当前 URL，否则必然再次触发 SNAPSHOT_CHANGED
        return await captureOnce(page, full, attempt === 0 ? knownUrl : null, t0, { allowDelta, forceFull });
      } catch (error) {
        const msg = String(error?.message ?? error);
        if (isContextNotReadyError(error) && attempt < 3) {
          await delay(120 * (attempt + 1), undefined, { signal });
          continue;
        }
        const raced = /SNAPSHOT_CHANGED/.test(msg);
        if (!raced || attempt >= 1) throw error;
        await page.waitForLoadState?.('domcontentloaded', { timeout: 5000 }).catch(() => {});
        await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 350, quietMs: 40 });
      }
    }
  }

  async function captureOnce(page, full, knownUrl, t0, { allowDelta = false, forceFull = false } = {}) {
    latest = undefined;
    const url = knownUrl || await currentUrl(page);
    assertAllowedPage(url);
    const marker = randomUUID();
    await page.evaluate(browserTargetIdentity, { op: 'watch', marker });
    const snapshot = await page.snapshot({ includeIframes: true });
    let candidateEntries = Object.entries(snapshot.xpathMap);
    // 大型企业数据表格/后台页常含 10,000+ DOM 节点，但压缩后快照仅呈现 ~200-500 个可引用 [id]；
    // 先按压缩可见集裁剪待核验 XPath，可将单步快照耗时从 5-14s 降至 ~150ms 且零损失可见目标安全校验。
    if (candidateEntries.length > 600) {
      const previewTree = formatPairedSnapshot(snapshot.formattedTree, full, snapshot.urlMap);
      const visibleIds = collectSnapshotVisibleIds(previewTree);
      if (visibleIds.size > 0 && visibleIds.size < candidateEntries.length) {
        candidateEntries = candidateEntries.filter(([id]) => visibleIds.has(id));
      }
    }
    const paths = [...new Set(candidateEntries.map(([, xp]) => targetXPath(xp)))];
    const { identities, states: rawStatesByPath } = await evaluateTargetIdentitiesChunked(page, {
      paths,
      marker,
      includeStates: true,
    });
    if (!isSameDocumentUrl(await currentUrl(page), url)) throw new Error('SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.');
    visited.add(url);
    latest = { url, ids: snapshot.xpathMap, links: snapshot.urlMap, identities };
    const controlStatesById = rawStatesByPath
      ? Object.fromEntries(
          candidateEntries
            .map(([id, xpath]) => [id, rawStatesByPath[targetXPath(xpath)]])
            .filter(([, tag]) => Boolean(tag)),
        )
      : undefined;
    const batchIdentities = config.allowBatch ? Object.fromEntries(candidateEntries
      .filter(([, xpath]) => !xpath.includes('//') && !/\/iframe(?:\[|\/)/i.test(xpath))
      .map(([id, xpath]) => [id, identities?.[targetXPath(xpath)]])) : undefined;
    const [rawTelemetry, pulseSnap] = await Promise.all([
      page.evaluate(capturePageStateTelemetryInPage).catch(() => null),
      page.evaluate(installPagePulseInPage).catch(() => {})
        .then(() => page.evaluate(readPagePulseInPage, pulseTransientSeq).catch(() => null)),
    ]);
    if (pulseSnap?.lastSeq > pulseTransientSeq) {
      pulseTransientSeq = pulseSnap.lastSeq;
    }
    const transientPrefix = formatTransientEventsBanner(pulseSnap?.transients || []);
    const rawGate = rawTelemetry?.accessGate ?? null;
    observedAccessGate = (rawGate && typeof rawGate === 'object' && typeof rawGate.kind === 'string') ? rawGate : null;
    const gatePrefix = observedAccessGate
      ? `[ACCESS_GATE_DETECTED: kind=${observedAccessGate.kind}${observedAccessGate.inModal ? ' (modal)' : ''}${observedAccessGate.heading ? ` — "${observedAccessGate.heading}"` : ''}. Do NOT guess credentials or codes. If this gate blocks your goal, stop immediately and return {"completed": false, "blocked": "${observedAccessGate.kind}", "answer": "Human verification required", "sources": ${JSON.stringify([url])}}.]\n`
      : '';
    const prevFailedCount = seenFailedRequestCount;
    const prevPageErrCount = seenPageErrorCount;
    const prevConsoleErrCount = seenConsoleErrorCount;
    let hasNewErrors = false;
    if (activeSession?.getDiagnostics) {
      const diagNow = await activeSession.getDiagnostics({ observationOnly: true }).catch(() => null);
      if (diagNow) {
        const failedTotal = Number(diagNow.failedRequestTotal) || (Array.isArray(diagNow.failedRequests) ? diagNow.failedRequests.length : 0);
        hasNewErrors = failedTotal > prevFailedCount
          || (diagNow.pageErrorCount ?? diagNow.pageErrors?.length) > prevPageErrCount
          || (diagNow.consoleErrorCount ?? diagNow.consoleErrors?.length) > prevConsoleErrCount;
      }
    }
    const stateDeltaPrefix = formatStateDeltaBanner({
      prevState: lastPageTelemetry,
      nextState: rawTelemetry,
      prevUrl: lastSnapshotUrl,
      nextUrl: url,
      hasNewErrors,
    });
    lastPageTelemetry = rawTelemetry;
    lastSnapshotUrl = url;
    const formattedBody = formatPairedSnapshot(snapshot.formattedTree, full, snapshot.urlMap, batchIdentities, controlStatesById);
    // 若二次格式化（注入状态/CSS 标签后）与初次预览存在边界差异，补采漏网可见 ID 的身份，确保凡出现在快照里的 [id] 100% 可点。
    if (candidateEntries.length < Object.keys(snapshot.xpathMap).length) {
      const finalVisibleIds = collectSnapshotVisibleIds(formattedBody);
      const missingPaths = [];
      for (const id of finalVisibleIds) {
        const rawXp = snapshot.xpathMap[id];
        if (!rawXp) continue;
        const normXp = targetXPath(rawXp);
        if (!identities[normXp]) missingPaths.push(normXp);
      }
      if (missingPaths.length > 0) {
        const extraMarker = randomUUID();
        await page.evaluate(browserTargetIdentity, { op: 'watch', marker: extraMarker }).catch(() => {});
        const extra = await evaluateTargetIdentitiesChunked(page, {
          paths: [...new Set(missingPaths)],
          marker: extraMarker,
          includeStates: false,
        }).catch(() => ({}));
        if (!isSameDocumentUrl(await currentUrl(page), url)) {
          latest = undefined;
          throw new Error('SNAPSHOT_CHANGED: The page navigated while capturing targets. Take a fresh snapshot.');
        }
        if (extra && typeof extra === 'object') Object.assign(identities, extra);
      }
    }
    if (full || forceFull) snapshotDelta.reset();
    const presented = snapshotDelta.present({
      url,
      formattedBody,
      full,
      forceFull: forceFull || !allowDelta,
    });
    return {
      url,
      formattedTree: gatePrefix + stateDeltaPrefix + transientPrefix + presented.text,
      ms: Math.round(performance.now() - t0),
      hasBusyIndicator: Boolean(rawTelemetry?.hasBusyIndicator),
      observationDelta: presented.kind,
      semanticHash: presented.semanticHash,
      savedChars: presented.savedChars,
    };
  }

  function budgetWarningPrefix() {
    if (!Number.isFinite(config.deadlineAt) || !Number.isFinite(config.budgetMs)) return '';
    const remainingMs = config.deadlineAt - Date.now();
    const warnThresholdMs = Math.max(15_000, Math.round(config.budgetMs * 0.2));
    if (remainingMs > 0 && remainingMs <= warnThresholdMs) {
      const secs = Math.max(1, Math.round(remainingMs / 1000));
      return `[TIME BUDGET WARNING: ~${secs}s remaining — stop new exploration and return your verified JSON answer now.]\n`;
    }
    return '';
  }

  async function waitForPostActionQuiescence() {
    if (!activeSession?.getDiagnostics) return { settled: true, waitedMs: 0 };
    return await waitForAdaptiveSettle(currentPageOrNull(), {
      activeSession,
      signal,
      maxMs: 250,
      quietMs: 30,
      pollMs: 15,
      checkAnimations: true,
    });
  }

  function currentPageOrNull() {
    return activeSession?.page ?? null;
  }

  async function executeWaitCondition(page, wait) {
    const waitBudget = wait.timeoutMs ?? 10_000;
    const deadline = Date.now() + waitBudget;
    if (wait.ms && !wait.text && !wait.textGone && !wait.selector && !wait.settled) {
      await delay(wait.ms, undefined, { signal });
      return;
    }
    if (wait.settled && !wait.text && !wait.textGone && !wait.selector) {
      const settleDeadline = Math.min(deadline, Date.now() + Math.min(waitBudget, 2_000));
      while (Date.now() <= settleDeadline) {
        signal.throwIfAborted();
        const busy = await page.evaluate(() => {
          if (typeof document.getAnimations !== 'function') return false;
          return document.getAnimations().some(anim => {
            if (anim.playState !== 'running') return false;
            const timing = anim.effect?.getComputedTiming?.();
            return timing && Number.isFinite(timing.endTime) && timing.endTime > 0 && timing.endTime < 5000;
          });
        }).catch(() => false);
        if (!busy) break;
        await delay(80, undefined, { signal });
      }
      if (wait.ms) await delay(wait.ms, undefined, { signal });
      return;
    }
    let matched = false;
    while (Date.now() <= deadline) {
      signal.throwIfAborted();
      const result = await page.evaluate(({ textNeedle, goneNeedle, sel }) => {
        if (sel) {
          let el;
          try { el = document.querySelector(sel); }
          catch { return 'invalid_selector'; }
          if (!el || getComputedStyle(el).visibility !== 'visible') return false;
          const r = el.getBoundingClientRect();
          if (r.width === 0 || r.height === 0) return false;
        }
        const bodyText = document.body?.innerText || '';
        return (!textNeedle || bodyText.includes(textNeedle)) && (!goneNeedle || !bodyText.includes(goneNeedle));
      }, { textNeedle: wait.text || '', goneNeedle: wait.textGone || '', sel: wait.selector || '' }).catch(() => false);
      if (result === 'invalid_selector') throw new Error('INVALID_WAIT_SELECTOR: Provide a valid CSS selector for wait.selector.');
      if (result) { matched = true; break; }
      await delay(200, undefined, { signal });
    }
    if (!matched) {
      const waited = waitBudget >= 1000 ? `${Math.round(waitBudget / 1000)}s` : `${waitBudget}ms`;
      const conditions = [
        wait.text && `text to appear: ${JSON.stringify(String(wait.text).slice(0, 80))}`,
        wait.textGone && `text to disappear: ${JSON.stringify(String(wait.textGone).slice(0, 80))}`,
        wait.selector && `selector to be visible: ${JSON.stringify(String(wait.selector).slice(0, 120))}`,
      ].filter(Boolean).join(' AND ');
      const observedUrl = await currentUrl(page).catch(() => '');
      const freshSnap = await takeSnapshot(page).catch(() => null);
      const snapAppendix = freshSnap
        ? `\n\nCurrent page snapshot (${freshSnap.url}):\n${freshSnap.formattedTree.slice(0, 2500)}`
        : '';
      throw new Error(`WAIT_TIMEOUT: waited ${waited} for ${conditions || 'the condition'}, but it never became true on ${observedUrl || 'the current page'}. Use the current page state below instead of blind waiting.${snapAppendix}`);
    }
  }

  async function staleSnapshotError(page, headline) {
    const fresh = await takeSnapshot(page).catch(() => null);
    if (!fresh) return new Error(`${headline} Take a fresh snapshot.`);
    return new Error(`${headline} Fresh snapshot attached below — retry directly with these updated IDs:\nURL: ${fresh.url}\n\n${fresh.formattedTree}`);
  }

  server.registerTool('run', {
    description: 'Provide one primary top-level operation per call (url, follow, download, history, wait, tab, dialog, or actions). You may optionally combine wait with url, follow, history, or actions in the same call to wait immediately after that operation. Save an observed HTTP(S) download link by ID with download (small files, explicit task downloadDir), or navigate to an authorized URL, open an observed link by ID with follow, move browser history (back/forward/reload), wait for a condition (text/textGone/selector/ms/settled), list/switch task tabs (tab), preset next native dialog handler (dialog), or execute 1..10 atomic actions by snapshot ID (click, dblclick, right_click, hover, fill, type, press, select, scroll, drag, upload), focused keys, or viewport coordinates (pointer_click, pointer_drag, pointer_wheel for Canvas/SVG/resize/text selection). Returns a fresh snapshot.',
    inputSchema: {
      url: z.url({ protocol: /^https?$/ }).optional(),
      follow: z.string().max(60).optional().describe('ID of an observed link to open in this task tab for read-only navigation.'),
      download: z.string().min(1).max(60).optional().describe('Observed link ID to export to the task download directory. Only a HTTP(S) link with the HTML download attribute is eligible.'),
      history: z.enum(['back', 'forward', 'reload']).optional().describe('Navigate browser history: back, forward, or reload.'),
      wait: z.strictObject({
        text: z.string().trim().min(1).max(200).optional().describe('Wait until this visible text appears on the page.'),
        textGone: z.string().trim().min(1).max(200).optional().describe('Wait until this text disappears from the page.'),
        selector: z.string().trim().min(1).max(300).optional().describe('Wait until a DOM element matching this CSS selector exists and is visible.'),
        ms: z.number().int().min(100).max(15_000).optional().describe('Optional fixed pause in milliseconds.'),
        settled: z.boolean().optional().describe('Wait briefly for active finite CSS transitions/animations to finish before taking the snapshot.'),
        timeoutMs: z.number().int().min(500).max(20_000).optional().describe('Max wait time in milliseconds (default 10000).'),
      }).refine(wait => wait.text || wait.textGone || wait.selector || wait.ms || wait.settled, {
        message: 'Provide at least one of wait.text, wait.textGone, wait.selector, wait.ms or wait.settled.',
      }).optional().describe('Wait for a UI condition or brief delay, then return a fresh snapshot.'),
      tab: z.strictObject({
        action: z.enum(['list', 'switch', 'open']),
        tabId: z.number().int().positive().optional().describe('Required when action is "switch".'),
        url: z.url({ protocol: /^https?$/ }).optional().describe('Required when action is "open".'),
      }).optional().describe('List tabs opened by this task, open a new child tab in this task group, or switch active CDP target to another task tab.'),
      dialog: z.strictObject({
        action: z.enum(['accept', 'dismiss']),
        promptText: z.string().max(1000).optional().describe('Optional text to submit when accepting a prompt() dialog.'),
      }).optional().describe('Preset how the next native browser alert/confirm/prompt/beforeunload dialog should be handled.'),
      actions: z.array(RefActionSchema).min(1).max(10).optional(),
      verify: z.array(z.strictObject({
        text: z.string().trim().min(1).max(200).optional(),
        absentText: z.string().trim().min(1).max(200).optional(),
        selector: z.string().trim().min(1).max(200).optional(),
        urlIncludes: z.string().trim().min(1).max(200).optional(),
      }).refine(v => v.text || v.absentText || v.selector || v.urlIncludes, {
        message: 'Each verify item must specify at least one of text, absentText, selector, or urlIncludes.',
      })).min(1).max(6).optional().describe('Optional final checks evaluated locally in-page after actions settle; at least one check must transition from false before actions to true after actions to finish locally.'),
      finishAnswer: z.union([z.string(), z.record(z.string(), z.unknown()), z.array(z.unknown())]).optional().describe('Final answer returned immediately if all verify checks pass without errors (skips extra LLM turn).'),
    },
  }, handle(async (page, { url, follow, download, history, wait, tab, dialog, actions, verify, finishAnswer }, { preUrl, setPostUrl, dispatch }) => {
    const t0 = performance.now();
    const primaryCount = [url, follow, download, history, tab, dialog, actions].filter(value => value !== undefined).length;
    const waitOnly = primaryCount === 0 && wait !== undefined;
    const waitWithSupportedPrimary = wait !== undefined && primaryCount === 1
      && (url !== undefined || follow !== undefined || history !== undefined || actions !== undefined);
    if (!(primaryCount === 1 && wait === undefined) && !waitOnly && !waitWithSupportedPrimary) {
      throw new Error('PRE_DISPATCH_REJECTED (0 actions dispatched): Provide exactly one of url, follow, download, history, wait, tab, dialog or actions (or pair wait with one of url/follow/history/actions).');
    }
    if (download !== undefined) {
      if (!config.exportDownloadLinks) {
        throw new Error('TARGET_UNAVAILABLE (0 actions dispatched): This task has no downloadDir configured; click the download link directly via run({actions:[{op:"click", id:...}]}) and verify the download in diagnostics().');
      }
      const id = normalizeSnapshotId(download);
      const target = await resolvePairedDownload(page, latest, id, preUrl);
      const xpath = target && targetXPath(target.xpath);
      const expected = xpath && latest.identities?.[xpath];
      if (!expected || await page.evaluate(browserTargetIdentity, { op: 'check', xpath, expected }) !== 'ok') throw new Error('TARGET_UNAVAILABLE (0 actions dispatched): Export requires an observed HTTP(S) download link and an explicit downloadDir.');
      const downloads = (await activeSession?.getDiagnostics?.())?.downloads ?? [];
      if (attemptedDownloadLinks.has(target.href) || downloads.some(item => item.url === target.href)) {
        throw new Error('A download for this link was already attempted in this task. Verify its original result before repeating it.');
      }
      attemptedDownloadLinks.add(target.href);
      dispatch.beginWrite('download');
      const file = await fetchPairedDownload(page, target, preUrl, config.downloadDir, signal);
      dispatch.confirmWrite(1);
      savedDownloads.push(file);
      toolTimings.push({ tool: 'run', mode: 'download', totalMs: Math.round(performance.now() - t0) });
      return text(JSON.stringify({ downloaded: file }));
    }
    if (dialog !== undefined) {
      if (!activeSession?.setNextDialog) throw new Error('Native dialog control is unavailable in this session.');
      const res = await activeSession.setNextDialog(dialog);
      toolTimings.push({ tool: 'run', mode: `dialog:${dialog.action}`, totalMs: Math.round(performance.now() - t0) });
      return text(`Next native dialog handler set: ${JSON.stringify(res.nextDialog)}`);
    }
    if (tab !== undefined) {
      if (!activeSession?.listTabs || !activeSession?.switchTab) throw new Error('Tab switching is unavailable in this session.');
      if (tab.action === 'list') {
        const res = await activeSession.listTabs();
        toolTimings.push({ tool: 'run', mode: 'tab:list', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify(res));
      }
      if (tab.action === 'open') {
        if (!tab.url) throw new Error('tab.url is required when tab.action is "open".');
        assertAllowedPage(tab.url);
        if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'tab:open' });
        const open = () => activeSession.openTab(tab.url);
        const created = await (control ? control.switchTarget(open) : open());
        await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 350, quietMs: 40 });
        if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'tab:open' });
        toolTimings.push({ tool: 'run', mode: 'tab:open', totalMs: Math.round(performance.now() - t0) });
        return text(JSON.stringify({ opened: created }));
      }
      if (!Number.isInteger(tab.tabId)) throw new Error('tab.tabId is required when tab.action is "switch".');
      latest = undefined;
      snapshotDelta.reset();
      if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'tab:switch' });
      const switchTab = () => activeSession.switchTab(tab.tabId);
      const switched = await (control ? control.switchTarget(switchTab) : switchTab());
      await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 250, quietMs: 40 });
      if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'tab:switch' });
      const newUrl = await currentUrl(page);
      assertAllowedPage(newUrl);
      const snap = await takeSnapshot(page);
      toolTimings.push({ tool: 'run', mode: 'tab:switch', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`Switched to tab ${switched.tabId} (${snap.url})\n\n${snap.formattedTree}`);
    }
    if (waitOnly) {
      await executeWaitCondition(page, wait);
      const settleMs = Math.round(performance.now() - t0);
      const snap = await takeSnapshot(page);
      const sideEvents = await formatRecentSideEvents();
      toolTimings.push({ tool: 'run', mode: 'wait', settleMs, totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`${budgetWarningPrefix()}${sideEvents}Wait condition satisfied.\nURL: ${snap.url}\n\n${snap.formattedTree}`);
    }
    if (history !== undefined) {
      latest = undefined;
      snapshotDelta.reset();
      if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: `history:${history}` });
      await control?.check();
      const tNavigation = performance.now();
      dispatch.beginWrite(`history:${history}`);
      if (history === 'back') await page.evaluate(() => window.history.back());
      else if (history === 'forward') await page.evaluate(() => window.history.forward());
      else await page.evaluate(() => window.location.reload());
      await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 450, quietMs: 40 });
      const newUrl = await currentUrl(page);
      assertAllowedPage(newUrl);
      const navigationWaitMs = Math.round(performance.now() - tNavigation);
      dispatch.confirmWrite(1, 'post_action_observation');
      let snap;
      let sideEvents;
      let settleMs = 0;
      try {
        const settleStart = performance.now();
        if (wait !== undefined) await executeWaitCondition(page, wait);
        settleMs = Math.round(performance.now() - settleStart);
        if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: `history:${history}` });
        snap = await takeSnapshot(page);
        sideEvents = await formatRecentSideEvents();
      } catch (postErr) {
        if (signal.aborted) throw postErr;
        dispatch.markPostDispatchFailure(postErr?.message || 'post_action_observation_failed');
        throw new Error(`POST_ACTION_OBSERVATION_FAILED (1 actions dispatched): ${postErr?.message || postErr}`);
      }
      toolTimings.push({ tool: 'run', navigationWaitMs, settleMs, mode: wait ? `history:${history}+wait` : `history:${history}`, totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length });
      return text(`${budgetWarningPrefix()}${sideEvents}History ${history}${wait ? ' + wait' : ''} -> ${snap.url}\n\n${snap.formattedTree}`);
    }
    if (follow !== undefined) {
      url = await resolvePairedLink(page, latest, normalizeSnapshotId(follow), preUrl);
      if (!url) throw await staleSnapshotError(page, 'TARGET_IDENTITY_CHANGED (0 actions dispatched): That ID is not a current authorized page link.');
    }
    if (url) {
      if (new URL(url).username || new URL(url).password) throw new Error('URL credentials are not accepted.');
      assertAllowedPage(url);
      latest = undefined;
      snapshotDelta.reset();
      if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'goto' });
      await control?.check();
      const tNavigation = performance.now();
      await navigateWithHealing(page, url, {
        timeoutMs: 35_000,
        readState: () => page.evaluate(STANDARD_PROBE),
      });
      signal.throwIfAborted();
      assertAllowedPage(await currentUrl(page));
      const navigationWaitMs = Math.round(performance.now() - tNavigation);
      const settleStart = performance.now();
      if (wait !== undefined) await executeWaitCondition(page, wait);
      const settleMs = Math.round(performance.now() - settleStart);
      if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'goto' });
      const snap = await takeSnapshot(page);
      const cleanNavUrl = sanitizeReplayUrl(snap.url);
      if (cleanNavUrl) await config.trace?.record('page_navigated', { url: cleanNavUrl }).catch(() => {});
      const sideEvents = await formatRecentSideEvents();
      toolTimings.push({ tool: 'run', mode: `${follow === undefined ? 'url' : 'follow'}${wait ? '+wait' : ''}`, totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms, snapshotChars: snap.formattedTree.length, navigationWaitMs, settleMs });
      return text(`${budgetWarningPrefix()}${sideEvents}Navigated to ${snap.url}${wait ? ' (wait satisfied)' : ''}\n\n${snap.formattedTree}`);
    }
    const startPageUrl = await currentUrl(page);
    const needsSnapshotIds = actions.some(a => a.op !== 'keys' && !isCoordinatePointerOp(a.op));
    if (needsSnapshotIds && (!latest || !isSameDocumentUrl(latest.url, startPageUrl))) {
      throw await staleSnapshotError(page, 'TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot is missing or stale.');
    }
    let executed = 0;
    let mutatingExecuted = 0;
    let navigationWaitMs = 0;
    let navigatedMidBatch = false;
    const openedTabNotes = [];
    // "keys" 不针对任何元素，只往当前焦点派发按键，因此不需要快照 ID，先于 XPath 解析分流处理。
    if (actions.every(a => a.op === 'keys')) {
      const hasTriggerKey = actions.some(a =>
        Array.isArray(a.keys) && a.keys.some(k => /^(?:enter|return|space| )$/i.test(String(k || '').trim())),
      );
      const activeHumanize = getHumanize(page);
      if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'keys' });
      for (const action of actions) {
        if (action.op !== 'keys') continue;
        const pause = action.delayMs ?? (activeHumanize ? Math.round(110 / activeHumanize.config.speed) : 80);
        for (const key of action.keys) {
          if (activeHumanize) await activeHumanize.showKeyPress(key);
          const mutates = isMutatingAction({ op: 'press', key });
          await control?.check();
          if (mutates) dispatch.beginWrite('keys');
          await page.keyPress(key);
          if (mutates) {
            dispatch.confirmWrite(1);
            mutatingExecuted += 1;
          }
          if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
          executed += 1;
        }
      }
      let snap;
      let sideEvents;
      try {
        if (wait !== undefined) {
          await executeWaitCondition(page, wait);
        } else if (hasTriggerKey) {
          await waitForPostActionQuiescence();
        }
        if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'keys' });
        snap = await takeSnapshot(page);
        setPostUrl(snap.url);
        sideEvents = await formatRecentSideEvents();
      } catch (postErr) {
        const msg = String(postErr?.message || postErr || '');
        if (signal.aborted || /^AUTH_REDIRECT_REQUIRED:|Browser went outside the site registered for this session/i.test(msg)) {
          throw postErr;
        }
        if (mutatingExecuted > 0) {
          dispatch.markPostDispatchFailure(msg || 'post_action_observation_failed');
          throw new Error(`POST_ACTION_OBSERVATION_FAILED (${executed} actions dispatched): ${msg}`);
        }
        throw postErr;
      }
      toolTimings.push({ tool: 'run', mode: wait ? 'keys+wait' : 'keys', totalMs: Math.round(performance.now() - t0), snapshotMs: snap.ms });
      return text(`${budgetWarningPrefix()}${sideEvents}Pressed ${executed} key(s) on the focused element${wait ? ' (wait satisfied)' : ''}.\nURL: ${snap.url}\n\n${snap.formattedTree}`);
    }
    const resolvedXPaths = [];
    for (const action of actions) {
      if (action.op === 'keys' || isCoordinatePointerOp(action.op)) {
        resolvedXPaths.push(null);
        continue;
      }
      const id = normalizeSnapshotId(action.id);
      const xpath = Object.hasOwn(latest.ids, id) ? latest.ids[id] : undefined;
      if (!xpath) {
        throw await staleSnapshotError(page, `TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot ID "${action.id}" is missing or stale. Copy the exact ID text inside brackets from the latest snapshot (e.g. "[0-25]" -> "0-25"); do not strip prefixes.`);
      }
      let targetXpath;
      if (action.op === 'drag') {
        const tid = normalizeSnapshotId(action.targetId);
        const dest = Object.hasOwn(latest.ids, tid) ? latest.ids[tid] : undefined;
        if (!dest) {
          throw await staleSnapshotError(page, `TARGET_IDENTITY_CHANGED (0 actions dispatched): Drag target ID "${action.targetId}" is missing or stale.`);
        }
        targetXpath = targetXPath(dest);
      }
      const normXp = targetXPath(xpath);
      const resolvedIdentity = latest.identities[normXp];
      if (!resolvedIdentity) {
        throw await staleSnapshotError(page, `TARGET_IDENTITY_CHANGED (0 actions dispatched): Snapshot ID "${action.id}" was outside the visible snapshot window or lacks verified identity; retry with an ID from the attached snapshot or call snapshot({full:true}).`);
      }
      resolvedXPaths.push({ xpath: normXp, targetXpath, link: latest.links?.[id], identity: resolvedIdentity });
    }
    if (config.exportDownloadLinks) {
      for (const [index, action] of actions.entries()) {
        if (action.op !== 'click' || !resolvedXPaths[index]) continue;
        const eligible = await page.evaluate(resolveAndInspectXPathInPage, {
          xpath: resolvedXPaths[index].xpath,
          mode: 'downloadLink',
        });
        if (eligible) throw new Error('TARGET_UNAVAILABLE (0 actions dispatched): Save this HTTP(S) link with run({download: observedLinkId}) to use the requested directory.');
      }
    }
    const shouldLocalVerify = Boolean(Array.isArray(verify) && verify.length > 0 && finishAnswer !== undefined && process.env.AAP_BROWSER_LOCAL_VERIFY !== '0');
    const evaluateVerifyChecksInPage = checks => {
      const bodyText = document.body?.innerText || '';
      const href = String(location.href || '');
      const perCheck = [];
      const reasons = [];
      for (const chk of checks) {
        let checkOk = true;
        if (chk.text && !bodyText.includes(chk.text)) {
          checkOk = false;
          reasons.push(`missing text ${JSON.stringify(chk.text)}`);
        }
        if (chk.absentText && bodyText.includes(chk.absentText)) {
          checkOk = false;
          reasons.push(`text still present ${JSON.stringify(chk.absentText)}`);
        }
        if (chk.urlIncludes && !href.includes(chk.urlIncludes)) {
          checkOk = false;
          reasons.push(`url missing ${JSON.stringify(chk.urlIncludes)}`);
        }
        if (chk.selector) {
          let el = null;
          try { el = document.querySelector(chk.selector); } catch { el = null; }
          if (!el) {
            checkOk = false;
            reasons.push(`missing selector ${JSON.stringify(chk.selector)}`);
          }
        }
        perCheck.push(checkOk);
      }
      return { passed: reasons.length === 0, perCheck, reasons };
    };
    const preVerifyOutcome = shouldLocalVerify
      ? await page.evaluate(evaluateVerifyChecksInPage, verify).catch(() => null)
      : null;
    latest = undefined;
    const actionVerifications = [];
    let batchStoppedEarlyReason = null;
    const batchBaselineDiag = (actions.length > 1 && activeSession?.getDiagnostics)
      ? await activeSession.getDiagnostics().catch(() => null)
      : null;
    const beforeDialogSeq = Number(batchBaselineDiag?.dialogState?.dialogSeq) || 0;
    const beforeFailedSeq = Number(batchBaselineDiag?.eventSeq) || 0;
    for (let i = 0; i < actions.length; i++) {
      await control?.check();
      if (i > 0 && activeSession?.getDiagnostics) {
        const liveDiag = await activeSession.getDiagnostics().catch(() => null);
        if (liveDiag?.dialogState?.dialogSeq > beforeDialogSeq) {
          batchStoppedEarlyReason = `Unexpected native dialog (${liveDiag.dialogState.type || 'alert'}) opened mid-batch`;
          break;
        }
        const newFailures = Array.isArray(liveDiag?.recentFailedRequests)
          ? liveDiag.recentFailedRequests.filter(r => (r.eventSeq ?? 0) > beforeFailedSeq)
          : [];
        const severe = newFailures.find(r => classifyNetworkFailureSeverity(r) === 'business_error');
        if (severe) {
          const detail = severe.status ? `HTTP ${severe.status}` : (severe.errorText || 'network failure');
          batchStoppedEarlyReason = `Business request failed mid-batch (${detail})`;
          break;
        }
      }
      const action = actions[i];
      if (action.op === 'keys') {
        const activeHumanize = getHumanize(page);
        if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'keys' });
        const pause = action.delayMs ?? (activeHumanize ? Math.round(110 / activeHumanize.config.speed) : 80);
        for (const key of action.keys) {
          if (activeHumanize) await activeHumanize.showKeyPress(key);
          const mutates = isMutatingAction({ op: 'press', key });
          await control?.check();
          if (mutates) dispatch.beginWrite('keys');
          await page.keyPress(key);
          if (mutates) {
            dispatch.confirmWrite(1);
            mutatingExecuted += 1;
          }
          if (pause > 0) await new Promise(resolve => setTimeout(resolve, pause));
          executed += 1;
        }
        if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'keys' });
        continue;
      }
      if (isCoordinatePointerOp(action.op)) {
        if (recording.isActive()) {
          await recording.captureKeyframe(page, 'pre', { op: action.op });
        }
        const mutates = isMutatingAction(action);
        if (mutates) dispatch.beginWrite(action.op);
        try {
          await dispatchPointerAction(page, action, { signal, humanize: getHumanize(page), showCursor: showCursor() });
        } catch (pointerErr) {
          if (mutates) dispatch.markUncertain(pointerErr?.message || 'pointer_dispatch_failed', action.op);
          throw pointerErr;
        }
        if (mutates) {
          dispatch.confirmWrite(1);
          mutatingExecuted += 1;
        }
        executed += 1;
        if (recording.isActive()) {
          await new Promise(r => setTimeout(r, 80));
          await recording.captureKeyframe(page, 'post', { op: action.op });
        }
        const tNavigation = performance.now();
        const navigated = await waitForPairedNavigation(page, startPageUrl, false, signal);
        navigationWaitMs += Math.round(performance.now() - tNavigation);
        if (navigated) {
          const postNavUrl = sanitizeReplayUrl(await currentUrl(page).catch(() => ''));
          if (postNavUrl) await config.trace?.record('page_navigated', { url: postNavUrl }).catch(() => {});
          navigatedMidBatch = i < actions.length - 1;
          break;
        }
        continue;
      }
      const { xpath, targetXpath, link, identity } = resolvedXPaths[i];
      if (action.op === 'upload') {
        for (const f of action.files) {
          if (!path.isAbsolute(f)) throw new Error(`Upload file path must be absolute: ${f}`);
          await access(f).catch(() => { throw new Error(`Upload file does not exist: ${f}`); });
        }
        const evalRes = await page.sendCDP('Runtime.evaluate', {
          expression: `(${resolveAndInspectXPathInPage.toString()})(${JSON.stringify({ xpath, mode: 'fileInput' })})`,
          returnByValue: false,
        });
        const objectId = evalRes?.result?.objectId;
        if (!objectId) throw new Error(`TARGET_UNAVAILABLE (${executed} actions dispatched): Target "${action.id}" is not a file input.`);
        try {
          if (recording.isActive()) await recording.captureKeyframe(page, 'pre', { op: 'upload' });
          dispatch.beginWrite('upload');
          await page.sendCDP('DOM.setFileInputFiles', { files: action.files, objectId });
          dispatch.confirmWrite(1);
          if (recording.isActive()) await recording.captureKeyframe(page, 'post', { op: 'upload' });
        } finally {
          await page.sendCDP('Runtime.releaseObject', { objectId }).catch(() => {});
        }
        mutatingExecuted += 1;
        executed += 1;
        continue;
      }
      const target = page.deepLocator('xpath=' + xpath);
      const needReplayableCss = Boolean((config.trace || pointActionGuard) && ['click', 'dblclick', 'right_click', 'fill', 'select', 'press', 'upload', 'drag'].includes(action.op));
      const clickInspectRaw = action.op === 'click'
        ? await page.evaluate(resolveAndInspectXPathInPage, { xpath, mode: needReplayableCss ? 'clickProbeAndCss' : 'clickProbe' }).catch(() => null)
        : null;
      const clickProbeRaw = clickInspectRaw && Object.hasOwn(clickInspectRaw, 'probe') ? clickInspectRaw.probe : clickInspectRaw;
      const expectLink = Boolean(clickProbeRaw?.sameTabLink && isPageLink(link, startPageUrl));
      const preFetchedCss = clickInspectRaw && Object.hasOwn(clickInspectRaw, 'stableCss') ? clickInspectRaw.stableCss : undefined;
      const blankHref = typeof clickProbeRaw === 'string' ? clickProbeRaw : (clickProbeRaw?.blankHref || null);
      if (clickProbeRaw && typeof clickProbeRaw === 'object') {
        if (clickProbeRaw.isFileInput) {
          throw new Error(`OS_BOUNDARY_HANDOFF (${executed} actions dispatched): Target "${action.id}" is a native <input type="file">. Do NOT click it (clicking opens an OS file dialog outside DOM); use run({actions:[{op:"upload", id:"${action.id}", files:["/abs/path"]}]}) instead. If a custom widget requires an OS-level dialog, hand off to desktop_inspect/desktop_act or human.`);
        }
        if (clickProbeRaw.externalProtocol) {
          throw new Error(`EXTERNAL_PROTOCOL_HANDOFF (${executed} actions dispatched): Target "${action.id}" opens native OS protocol "${clickProbeRaw.externalProtocol.protocol}" (${clickProbeRaw.externalProtocol.href}), which triggers an OS app launcher outside browser DOM. Do not click blindly; handle via desktop_inspect/desktop_act or return completed: false for human handoff.`);
        }
      }
      const beforeTabsRes = blankHref && activeSession?.listTabs
        ? await activeSession.listTabs().catch(() => ({ tabs: [] }))
        : null;
      const beforeTabsCount = beforeTabsRes?.tabs?.length ?? 0;
      const beforeTabIds = beforeTabsRes ? new Set(beforeTabsRes.tabs.map(t => t.tabId)) : null;
      const originTabId = beforeTabsRes?.activeTabId ?? beforeTabsRes?.tabs?.find(t => t.active)?.tabId ?? null;
      if (config.guideMode === 'narrate') {
        narrateStepSeq += 1;
        await narratePairedAction(page, xpath, action, narrateStepSeq);
      }
      const recState = recording.getState();
      const activeHumanize = getHumanize(page);
      const preview = recState || config.foreground || (config.guideMode && config.guideMode !== 'off');
      const visual = !activeHumanize && (preview || showCursor()) ? {
        showCursor: showCursor(),
        showActionHud: Boolean(preview) && (recState?.showActionHud ?? config.recordVideo?.showActionHud ?? true),
      } : null;
      if (visual && preview) await showBrowserAction(page, target, action.op, xpath, visual);
      if (recState) {
        await new Promise(r => setTimeout(r, 40));
        await recording.captureKeyframe(page, 'pre', { op: action.op });
      }
      const replayableMeta = preFetchedCss !== undefined
        ? preFetchedCss
        : (needReplayableCss
          ? await page.evaluate(resolveAndInspectXPathInPage, { xpath, mode: 'stableCss' }).catch(() => null)
          : null);
      if (pointActionGuard && isPointGuardEligibleAction(action)) {
        const pointLabel = extractElementPointLabel(identity);
        const pointCheck = pointActionGuard.evaluate({
          op: action.op,
          pageUrl: startPageUrl,
          selector: replayableMeta?.selector || '',
          label: pointLabel,
        });
        if (pointCheck.decision === 'deny') {
          throw new Error(`POINT_POLICY_DENIED (${executed} actions dispatched): Action "${action.op}" on "${pointCheck.label}" denied by safety policy (${pointCheck.matchedRule?.ruleId || 'policy'}).`);
        }
        if (pointCheck.decision === 'allow_authorized') {
          await config.trace?.record('point_action_authorized', {
            op: action.op,
            ruleId: pointCheck.matchedRule?.ruleId,
            selector: replayableMeta?.selector || '',
            label: pointLabel.slice(0, 100),
            remaining: pointCheck.remaining,
          }).catch(() => {});
        } else if (pointCheck.decision === 'require_approval') {
          let shotPath = '';
          try {
            if (replayableMeta?.selector) {
              await page.evaluate(renderAnnotationsInPage, {
                containerId: ANNOTATE_CONTAINER_ID,
                items: [{
                  selector: replayableMeta.selector,
                  label: `待授权点位: ${pointCheck.point.label.slice(0, 48)}`,
                  severity: 'warning',
                }],
                styles: SEVERITY_STYLES,
                fullPage: false,
                spotlight: true,
              }).catch(() => {});
            }
            const shot = await savePng(page, 'point-guard', []);
            shotPath = shot?.filePath || '';
          } catch {} finally {
            if (replayableMeta?.selector) {
              await page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
            }
          }
          const opId = config.operationId || `op_${Date.now()}`;
          const actionHash = computeActionFingerprint({ domain: 'browser', target: config.startUrl, goal: config.goal || '' });
          const pointGrantScope = {
            allowedActions: [{
              op: pointCheck.point.op,
              origin: pointCheck.point.origin,
              ...(pointCheck.point.pathname ? { pathname: pointCheck.point.pathname } : {}),
              ...(pointCheck.point.selector ? { selector: pointCheck.point.selector } : {}),
              label: pointCheck.point.label.slice(0, 120),
              ...(pointCheck.matchedRule?.ruleId ? { ruleId: pointCheck.matchedRule.ruleId } : {}),
              maxCount: 1,
            }],
          };
          const riskLevel = pointCheck.matchedRule?.riskLevel || 'high';
          const kernel = openStateKernel({ env: process.env });
          let ticket;
          let requiresHumanChannel = false;
          try {
            requiresHumanChannel = pointCheck.matchedRule?.action === 'require_human_approval'
              || riskLevel === 'critical'
              || kernel.getApprovalPolicyMode(process.env) === 'strict';
            ticket = kernel.issueApproval({
              operationId: opId,
              kind: 'point_action_guard',
              actionSummary: `高危交互点位拦截: ${pointCheck.point.op} "${pointCheck.point.label.slice(0, 100)}" @ ${pointCheck.point.origin}${pointCheck.point.pathname || ''}`,
              actionHash,
              screenshotPath: shotPath,
              grantScope: pointGrantScope,
              riskLevel,
              requireHumanChannel: requiresHumanChannel,
            });
          } finally {
            kernel.close();
          }
          pendingPointApproval = {
            status: 'approval_required',
            operationId: opId,
            approvalId: ticket.approvalId,
            actionHash,
            grantScope: ticket.grantScope,
            grantScopeSummary: ticket.grantScopeSummary,
            ...(shotPath ? { screenshotPath: shotPath } : {}),
            riskLevel,
            requiresHumanChannel,
            priorDispatch: Boolean(mutatingExecuted > 0 || dispatch.receipt().priorDispatched),
            matchedRule: pointCheck.matchedRule,
            interceptedPoint: pointCheck.point,
            message: requiresHumanChannel
              ? `High-risk control "${pointCheck.point.label.slice(0, 80)}" intercepted before dispatch. Confirm via host elicitation or run "aap recipe approve ${ticket.approvalId}", then retry with operation.id ("${opId}") and approvalId ("${ticket.approvalId}") to allow ONLY this point.`
              : `High-risk control "${pointCheck.point.label.slice(0, 80)}" intercepted before dispatch. Confirm with the user, approve via aap_resume, then retry with operation.id ("${opId}") and approvalId ("${ticket.approvalId}") to allow ONLY this point.`,
          };
          throw new Error(`POINT_APPROVAL_REQUIRED (${executed} actions dispatched): ${pendingPointApproval.message}`);
        }
      }
      const mutates = isMutatingAction(action);
      await control?.check();
      if (mutates) dispatch.beginWrite(action.op);
      let outcome;
      try {
        const identityFn = visual?.showCursor ? identityWithCursor : browserTargetIdentity;
        outcome = await guardedSnapshotAction(page, identityFn, { xpath, ...(targetXpath !== undefined ? { targetXpath } : {}), expected: identity }, action,
          randomUUID(), selector => page.deepLocator(selector), {
            humanize: activeHumanize,
            pointerPhase: visual ? (point, phase) => showBrowserAction(page, point, action.op, null, { ...visual, phase }) : undefined,
            ...(currentViewport(page)?.mobile && action.op === 'click' && {
              tap: (x, y) => dispatchTouchAction(page, {op: 'tap', x, y}, {signal, humanize: activeHumanize, showCursor: showCursor()}),
            }),
          });
      } catch (actionErr) {
        if (mutates) dispatch.markUncertain(actionErr?.message || 'action_dispatch_failed', action.op);
        throw actionErr;
      }
      if (outcome === 'stale' || outcome === 'partial') {
        const dispatchedCount = executed + Number(outcome === 'partial');
        if (mutates) {
          if (outcome === 'partial') {
            control?.uncertain();
            dispatch.confirmWrite(1, action.op);
            mutatingExecuted += 1;
          } else {
            dispatch.markRejectedBeforeDispatch('TARGET_IDENTITY_CHANGED', action.op);
          }
        }
        throw await staleSnapshotError(page, `TARGET_IDENTITY_CHANGED (${dispatchedCount} actions dispatched): Snapshot ID "${action.id}" no longer matches its business target.`);
      }
      if (outcome !== 'ok') {
        if (mutates) dispatch.markRejectedBeforeDispatch('TARGET_UNAVAILABLE', action.op);
        throw await staleSnapshotError(page, `TARGET_UNAVAILABLE (${executed} actions dispatched): Target "${action.id}" is disabled, covered or unavailable.`);
      }
      if (mutates) {
        dispatch.confirmWrite(1, action.op);
        mutatingExecuted += 1;
      }
      executed += 1;
      if (recording.isActive()) {
        await new Promise(r => setTimeout(r, 80));
        await recording.captureKeyframe(page, 'post', { op: action.op });
      }
      if (blankHref && activeSession?.openTab && activeSession?.listTabs) {
        await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 150, quietMs: 40 });
        let afterTabs = await activeSession.listTabs().catch(() => ({ tabs: [] }));
        if (afterTabs.tabs.length <= beforeTabsCount) {
          try {
            assertAllowedPage(blankHref);
            const openLink = () => activeSession.openTab(blankHref);
            await (control ? control.switchTarget(openLink) : openLink());
            await waitForAdaptiveSettle(page, { activeSession, signal, maxMs: 250, quietMs: 40 });
            afterTabs = await activeSession.listTabs().catch(() => afterTabs);
          } catch (error) {
            if (signal.aborted || String(error.message).includes('BROWSER_CONTROL_')) throw error;
          }
        }
        const newlyOpened = (afterTabs.tabs || []).filter(t => beforeTabIds && !beforeTabIds.has(t.tabId));
        const newest = newlyOpened[newlyOpened.length - 1];
        if (newest?.tabId) {
          const backHint = originTabId ? `, then switch back to tabId=${originTabId}` : '';
          openedTabNotes.push(`[STATE DELTA — NEW TAB OPENED: tabId=${newest.tabId} url=${newest.url || blankHref} — inspect with run({tab:{action:"switch", tabId:${newest.tabId}}})${backHint}.]\n`);
        }
      }
      if (action.op === 'scroll') {
        await new Promise(r => setTimeout(r, 50));
      }
      const tNavigation = performance.now();
      const navigated = await waitForPairedNavigation(page, startPageUrl, expectLink, signal);
      navigationWaitMs += Math.round(performance.now() - tNavigation);
      const semanticTargetFromIdentity = identity && typeof identity === 'object'
        ? {
            ...(typeof identity.role === 'string' && identity.role.trim() ? { role: identity.role.trim().slice(0, 60) } : {}),
            ...(typeof identity.name === 'string' && identity.name.trim() ? { name: identity.name.trim().slice(0, 160) } : {}),
          }
        : null;
      const hasSemanticTarget = Boolean(semanticTargetFromIdentity && (semanticTargetFromIdentity.role || semanticTargetFromIdentity.name));
      if (replayableMeta?.selector || hasSemanticTarget) {
        await config.trace?.record('replayable_step', {
          op: action.op,
          ...(replayableMeta?.selector ? { selector: replayableMeta.selector } : {}),
          ...(hasSemanticTarget ? { target: semanticTargetFromIdentity } : {}),
          ...(replayableMeta?.fieldHint ? { fieldHint: replayableMeta.fieldHint } : {}),
          ...(action.op === 'press' && action.key ? { key: action.key } : {}),
          ...(navigated ? { waitForNavigation: true } : {}),
          ok: true,
        }).catch(() => {});
      }
      if (navigated) {
        const postNavUrl = sanitizeReplayUrl(await currentUrl(page).catch(() => ''));
        if (postNavUrl) await config.trace?.record('page_navigated', { url: postNavUrl }).catch(() => {});
        navigatedMidBatch = i < actions.length - 1;
        break;
      }
      if ((i === actions.length - 1 || actions.length === 1) && ['fill', 'type', 'select', 'click', 'upload'].includes(action.op)) {
        const checkReceipt = await verifyActionControlState(page, { xpath, action });
        if (checkReceipt) actionVerifications.push(checkReceipt);
      }
    }
    const actionMs = Math.max(0, Math.round(performance.now() - t0) - navigationWaitMs);
    const hasInteractiveTrigger = executed > 0 && !navigatedMidBatch && actions.some(a =>
      ['click', 'dblclick', 'select', 'drag'].includes(a.op)
      || (a.op === 'press' && /^(?:enter|return|space| )$/i.test(String(a.key || '').trim())),
    );
    let snap;
    let sideEvents;
    let settleMs = 0;
    try {
      const settleStart = performance.now();
      if (wait !== undefined) await executeWaitCondition(page, wait);
      else if (hasInteractiveTrigger) await waitForPostActionQuiescence();
      settleMs = Math.round(performance.now() - settleStart);
      const allowDelta = config.enableSnapshotDelta !== false && !navigatedMidBatch && !batchStoppedEarlyReason;
      snap = await takeSnapshot(page, false, null, { allowDelta });
      // 零延迟税的瞬态 Busy 自动收敛：仅当快照实测页面正显示可见 [aria-busy="true"] 或 [role="progressbar"]
      // （如乐观提交/异步加载按钮）时才短暂等待其稳定（上限 500ms）并刷新快照；常规静态页面 0ms 额外开销。
      let snapshotMs = snap.ms;
      if (wait === undefined && hasInteractiveTrigger && snap.hasBusyIndicator) {
        const busyStart = performance.now();
        const busyDeadline = Date.now() + 500;
        while (Date.now() < busyDeadline) {
          signal.throwIfAborted();
          await delay(85, undefined, { signal }).catch(() => {});
          const busyProbe = page.evaluate(() => {
            const nodes = document.querySelectorAll('[aria-busy="true"], [role="progressbar"]');
            for (const el of nodes) {
              const st = window.getComputedStyle(el);
              if (st.display === 'none' || st.visibility === 'hidden' || Number(st.opacity) === 0) continue;
              const r = el.getBoundingClientRect();
              if (r.width >= 4 && r.height >= 4) return true;
            }
            return false;
          }).catch(() => false);
          const [stillBusy, diag] = await Promise.all([busyProbe, activeSession?.getDiagnostics?.({ observationOnly: true }).catch(() => null)]);
          const inFlight = Number(diag?.networkObservation?.inFlightFetchCount || 0);
          if (!stillBusy && inFlight <= 0) break;
        }
        settleMs += Math.round(performance.now() - busyStart);
        snap = await takeSnapshot(page);
        snapshotMs += snap.ms;
      }
      snap.ms = snapshotMs;
      setPostUrl(snap.url);
      sideEvents = await formatRecentSideEvents();
    } catch (postErr) {
      const msg = String(postErr?.message || postErr || '');
      if (signal.aborted || /^AUTH_REDIRECT_REQUIRED:|Browser went outside the site registered for this session/i.test(msg)) {
        throw postErr;
      }
      if (mutatingExecuted > 0) {
        dispatch.markPostDispatchFailure(msg || 'post_action_observation_failed');
        throw new Error(`POST_ACTION_OBSERVATION_FAILED (${executed} actions dispatched): ${msg}`);
      }
      throw postErr;
    }
    const tabDeltaPrefix = openedTabNotes.join('');
    const verifyPrefix = formatActionVerificationBanner(actionVerifications);
    const earlyStopPrefix = batchStoppedEarlyReason ? `[BATCH STOPPED EARLY: ${batchStoppedEarlyReason}]\n` : '';
    const lastVerification = actionVerifications.at(-1);
    await config.trace?.record('pulse.step', {
      pulse: {
        observationDelta: snap.observationDelta || 'full',
        verificationState: lastVerification ? lastVerification.state : (actionVerifications.length === 0 ? 'skipped' : 'pending'),
        dispatchState: dispatch.receipt().state,
        savedChars: snap.savedChars || 0,
        settleMs,
        stepDurationMs: Math.round(performance.now() - t0),
      },
    }).catch(() => {});
    toolTimings.push({
      tool: 'run',
      mode: wait ? 'actions+wait' : 'actions',
      count: executed, actionMs, settleMs,
      totalMs: Math.round(performance.now() - t0),
      snapshotMs: snap.ms,
      snapshotChars: snap.formattedTree.length,
      navigationWaitMs,
    });
    const note = batchStoppedEarlyReason
      ? ` (stopped early: ${batchStoppedEarlyReason})`
      : navigatedMidBatch ? ` (stopped early after navigation to ${snap.url})` : '';
    let localVerifyBanner = '';
    if (shouldLocalVerify) {
      const hasSevereSideEvents = /\[(?:ACCESS_GATE_DETECTED|NEW FAILED REQUEST|NEW PAGE ERROR)\b/.test(sideEvents || '');
      if (batchStoppedEarlyReason || navigatedMidBatch || hasSevereSideEvents) {
        localVerifyBanner = `[LOCAL VERIFY SKIPPED: ${batchStoppedEarlyReason || (navigatedMidBatch ? 'navigated mid-batch' : 'page/request error detected')}]\n`;
      } else {
        const verifyOutcome = await page.evaluate(evaluateVerifyChecksInPage, verify)
          .catch(err => ({ passed: false, perCheck: [], reasons: [String(err?.message || err)] }));
        const preFlags = Array.isArray(preVerifyOutcome?.perCheck) ? preVerifyOutcome.perCheck : null;
        const transitionedCount = preFlags
          ? (verifyOutcome.perCheck || []).filter((ok, idx) => ok && preFlags[idx] === false).length
          : 0;
        if (verifyOutcome.passed && transitionedCount >= 1) {
          // The transition proves the action, but the caller may still need an artifact
          // or the complete receipt. Give the agent the new state, without replaying.
          const wantsCapture = /截图|截屏|屏幕快照|screenshot|screen[ -]capture|clipSelector/i.test(config.goal || '');
          const answer = JSON.stringify(finishAnswer);
          const partialReceipt = snap.formattedTree.split('\n').some(line =>
            verify.some((check, i) => !preFlags[i] && check.text && line.includes(check.text))
            && line.match(/\b[\w.-]+=[\w.@%+-]+/g)?.some(field => !answer.includes(field)));
          const pending = wantsCapture && !savedScreenshots.length
            ? 'Check the capture requirement and save the requested screenshot with save:true.'
            : partialReceipt ? 'Check the visible receipt and report the complete requested result, preserving non-sensitive key=value fields.' : '';
          if (pending) {
            return text(`[ACTION VERIFIED] Do not repeat the completed actions. ${pending}\nURL: ${snap.url}\n\n${snap.formattedTree}`);
          }
          const localFinish = { completed: true, answer: finishAnswer, sources: [snap.url] };
          return {
            content: [{ type: 'text', text: `[LOCAL VERIFY PASSED] Executed ${executed}/${actions.length} action(s) and verified ${transitionedCount} transitioned check(s) on ${snap.url}.` }],
            structuredContent: { localFinish },
          };
        }
        if (!verifyOutcome.passed) {
          localVerifyBanner = `[LOCAL VERIFY FAILED: ${verifyOutcome.reasons.join('; ') || 'check failed'}]\n`;
        } else if (!preFlags) {
          localVerifyBanner = '[LOCAL VERIFY SKIPPED: pre-action baseline unavailable]\n';
        } else {
          localVerifyBanner = '[LOCAL VERIFY REJECTED: all checks were already true before actions ran; at least one check must transition false -> true]\n';
        }
      }
    }
    return text(`${budgetWarningPrefix()}${localVerifyBanner}${earlyStopPrefix}${verifyPrefix}${tabDeltaPrefix}${sideEvents}Executed ${executed}/${actions.length} action(s)${note}${wait ? ' + wait satisfied' : ''}.\nURL: ${snap.url}\n\n${snap.formattedTree}`);
  }, 'run'));

  registerPairedGuideTool({
    server,
    handle,
    getLatest: () => latest,
    takeSnapshot,
    savePng,
    recording,
    toolTimings,
    text,
  });

  function finish(forceClose = false) {
    closing = true;
    return cleanup ??= (async () => {
      await control?.close();
      if (activeSession?.page) {
        await activeSession.page.evaluate(clearGuideInPage, GUIDE_CONTAINER_ID).catch(() => {});
        await activeSession.page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
      }
      await recording.finalize().catch(() => {});
      const session = (await connection?.catch(() => undefined)) ?? config.reusedSession;
      if (!session) return { status: 'not-opened' };
      if (typeof config.onFinishSession === 'function') {
        return await config.onFinishSession(session, { forceClose });
      }
      return await session.finish(!forceClose && config.keepOpen);
    })();
  }
  async function bootstrap() {
    signal.throwIfAborted();
    const page = await ensureConnected();
    control ??= await attachControl(page, {
      signal, trace: config.trace, protectedTask: Boolean(config.operationId || config.hasWriteGate),
    });
    signal = AbortSignal.any([signal, control.stopSignal]);
    const initialUrl = await currentUrl(page);
    assertAllowedPage(initialUrl);
    if (config.recordVideo?.enabled && config.recordVideo.mode !== 'manual') {
      await recording.start(page).catch(() => {});
    }
    let snap;
    try {
      snap = await takeSnapshot(page, false, initialUrl);
    } catch (err) {
      // 初始只读预检快照尚未派发任何页面动作；扩展刚重载或主世界刚切换时短退避重试一次
      if (!signal.aborted && (/The Stagehand extension did not respond/i.test(String(err?.message || err)) || isContextNotReadyError(err))) {
        await delay(350, undefined, { signal });
        snap = await takeSnapshot(page, false, initialUrl);
      } else {
        throw err;
      }
    }
    const cleanInitUrl = sanitizeReplayUrl(snap.url);
    if (cleanInitUrl) await config.trace?.record('page_navigated', { url: cleanInitUrl }).catch(() => {});
    toolTimings.push({ tool: 'preflight_snapshot', totalMs: snap.ms, snapshotChars: snap.formattedTree.length });
    return { url: snap.url, formattedTree: snap.formattedTree };
  }

  async function refreshAccessGate() {
    if (closing || !activeSession?.page) return observedAccessGate;
    try {
      const page = activeSession.page;
      const liveUrl = await currentUrl(page).catch(() => '');
      const rawTelemetry = await Promise.race([
        page.evaluate(capturePageStateTelemetryInPage),
        delay(1_500).then(() => null),
      ]).catch(() => null);
      if (rawTelemetry && typeof rawTelemetry === 'object') {
        const rawGate = rawTelemetry.accessGate ?? null;
        observedAccessGate = (rawGate && typeof rawGate === 'object' && typeof rawGate.kind === 'string')
          ? { ...rawGate, ...(liveUrl ? { url: liveUrl } : {}) }
          : null;
      }
    } catch {}
    return observedAccessGate;
  }

  return {
    server,
    bootstrap,
    finish,
    reviewSession: () => activeSession,
    get control() { return control && { ...control, reobserve }; },
    visited: () => visited,
    attachedTab: () => activeSession?.attachedTab ?? config.attachedTabMeta ?? null,
    observedAccessGate: () => observedAccessGate,
    refreshAccessGate,
    pendingPointApproval: () => pendingPointApproval,
    diagnostics: async () => (activeSession?.getDiagnostics ? await activeSession.getDiagnostics().catch(() => null) : null),
    screenshots: () => [...savedScreenshots],
    downloadArtifacts: () => [...savedDownloads],
    recording: () => recording.getSaved(),
    timings: () => ({
      connect: { ...connectTimings },
      tools: [...toolTimings],
      toolsTotalMs: toolTimings.reduce((sum, item) => sum + item.totalMs, 0),
    }),
  };
}
