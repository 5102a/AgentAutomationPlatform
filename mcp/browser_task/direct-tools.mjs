import { applyViewport, currentViewport } from './mobile-device.mjs';
import { attachControl } from './control.mjs';
import { randomUUID } from 'node:crypto';
import { mkdir, writeFile } from 'node:fs/promises';
import path from 'node:path';
import { setTimeout as delay } from 'node:timers/promises';
import { z } from 'zod';
import {
  ANNOTATE_CONTAINER_ID,
  SEVERITY_STYLES,
  clearAnnotationsInPage,
  renderAnnotationsInPage,
} from './annotate.mjs';
import {
  browserBatchSteps,
  browserBatchTimeout,
  isMutatingBrowserBatchSteps,
  runBrowserBatch,
  withBatchDeadline,
} from './browser-batch.mjs';
import { extractInteractiveMapInPage } from './browser-interactive-map.mjs';
import { executeReadOnlyProbe, validateReadOnlyProbeCode } from './browser-readonly-probe.mjs';
import { createEphemeralTabPool, DEFAULT_IDLE_TTL_MS, MAX_IDLE_TTL_MS, MIN_IDLE_TTL_MS } from './ephemeral-tab-pool.mjs';
import {
  COORD_GRID_CONTAINER_ID,
  capturePageStateTelemetryInPage,
  clearCoordinateGridInPage,
  renderCoordinateGridInPage,
  runMultiEnvFrontendAudit,
} from './frontend-audit.mjs';
import { appendBrowserTraceIndex, browserExecutionErrorCode, createBrowserTrace, safeTraceUrl } from './browser-task-recovery.mjs';
import { acquireCrossProcessLease } from '../shared/cross-process-lease.mjs';
import { extractTraceContextFromMeta } from '../shared/trace-engine.mjs';
import {
  GUIDE_CONTAINER_ID,
  GUIDE_STYLE_THEME,
  renderGuideInPage,
} from './guide-overlay.mjs';
import { createHumanizeController, normalizeHumanize } from './humanize.mjs';
import { resolveLaneHeadersWithProfiles } from './lane-headers.mjs';
import {
  PROVIDER_NAME_RE,
  applyHeaderProfilesImport,
  exportHeaderProfilesJson,
  exportProfileAsCurl,
  normalizeHeaderProfile,
  parseHeaderProfilesImport,
  readProviderHeaderStore,
  summarizeHeaderStoreForMcp,
  writeProviderHeaderStore,
} from '../shared/header-profiles.mjs';
import { formatHeaderExport, isMaskedHeader, parseCurlHeaders, parseHeaderInput } from './stagehand-extension/header-io.mjs';
import { normalizeMockRoutes } from './mock-routes.mjs';
import { createPairedRecordingController } from './paired-recording.mjs';
import { compactSnapshot } from './platform.mjs';
import { measureClipSelectorInPage } from './safe-scroll.mjs';
import { applyRecordingViewportDpr, normalizeRecordVideo } from './screencast-recorder.mjs';
import { assertAllowedPage, createCachedProviderProbe, selectReachableSession, selectSession } from './session-routing.mjs';
import { connectStagehandNative, listNativeBrowserTabs, notifyNativeProviderHeaderSync, probeNativeProvider } from './stagehand-native-client.mjs';
import { normalizeAttachTab, resolveAttachTabTarget } from './attach-tab.mjs';
import { evaluateWithContextHeal, navigateWithHealing, STANDARD_PROBE } from './stagehand-navigation-heal.mjs';
import { capturePairedScreenshot } from './stagehand-paired-browser.mjs';
import { buildGrantScopeSummary, computeActionFingerprint, evaluatePolicyGate, openStateKernel, sanitizeReplayUrl } from '../shared/state-kernel.mjs';
import { describeNativeProviders, listUnregisteredChromeProfiles, nativeFiles, readChromeProfileNames, readState } from './stagehand-native-state.mjs';
import {
  buildAuthorizedWriteGateRoutes,
  buildDryRunMockRoutes,
  buildGrantScopeFromSideEffects,
  buildReadOnlyNetworkShieldRoutes,
  extractReadOnlyBlockedWrites,
  extractScopeViolations,
  extractSideEffectSummary,
} from './web-dry-run.mjs';

const directWaitForSchema = z.strictObject({
  text: z.string().trim().min(1).max(200).optional().describe('Wait until this visible text appears on the page.'),
  selector: z.string().trim().min(1).max(300).optional().describe('Wait until a DOM element matching this CSS selector exists and is visible.'),
  settled: z.boolean().optional().describe('Wait briefly for active finite CSS transitions/animations to finish.'),
  ms: z.number().int().min(50).max(15_000).optional().describe('Optional fixed pause in milliseconds after navigation.'),
  timeoutMs: z.number().int().min(500).max(20_000).optional().describe('Max wait timeout in milliseconds (default 10000).'),
}).refine(w => w.text || w.selector || w.settled || w.ms, {
  message: 'waitFor requires at least one of text, selector, settled, or ms.',
});

const TRANSPORT_DISCONNECTED_RE = /Target closed|Session closed|TASK_TAB_DETACHED|not connected|WebSocket|has been closed|ECONNREFUSED|Extension disconnected/i;

async function runDirectWaitFor(page, waitFor, signal, session = null) {
  if (!waitFor) return 0;
  const started = performance.now();
  const budgetMs = waitFor.timeoutMs ?? 10_000;
  const deadline = Date.now() + budgetMs;

  const ensureTransportAlive = () => {
    const why = session?.isTransportClosed?.();
    if (why) {
      throw Object.assign(new Error(`TASK_TAB_DETACHED: CDP transport closed while waiting (${why}).`), { code: 'TASK_TAB_DETACHED' });
    }
  };

  if (waitFor.selector || waitFor.text) {
    let matched = false;
    while (Date.now() <= deadline) {
      signal?.throwIfAborted();
      ensureTransportAlive();
      let status;
      try {
        status = await page.evaluate(({ sel, needle }) => {
          const splitDeep = s => String(s || '').split(/\s*>>>\s*/).map(x => x.trim()).filter(Boolean);
          const queryDeep = (root, rawSel) => {
            const parts = splitDeep(rawSel);
            if (!parts.length || !root) return { ok: false, nodes: [] };
            if (parts.length > 1) {
              let roots = [root];
              const out = [];
              for (let i = 0; i < parts.length; i += 1) {
                const next = [];
                for (const r of roots) {
                  let ms;
                  try { ms = Array.from(r.querySelectorAll(parts[i])); } catch { return { ok: false, nodes: [] }; }
                  for (const el of ms) {
                    if (i === parts.length - 1) out.push(el);
                    else if (el.shadowRoot) next.push(el.shadowRoot);
                  }
                }
                roots = next;
                if (!roots.length) break;
              }
              return { ok: true, nodes: out };
            }
            let direct;
            try { direct = Array.from(root.querySelectorAll(parts[0])); } catch { return { ok: false, nodes: [] }; }
            if (direct.length > 0) return { ok: true, nodes: direct };
            const out = [];
            const seen = new Set();
            const walk = node => {
              let all = [];
              try { all = Array.from(node.querySelectorAll('*')); } catch {}
              for (const el of all) {
                if (!el.shadowRoot) continue;
                try {
                  for (const m of el.shadowRoot.querySelectorAll(parts[0])) {
                    if (!seen.has(m)) { seen.add(m); out.push(m); }
                  }
                } catch {}
                walk(el.shadowRoot);
              }
            };
            walk(root);
            return { ok: true, nodes: out };
          };
          const collectDeepText = root => {
            const parts = [];
            const seen = new Set();
            const walk = node => {
              if (!node || seen.has(node)) return;
              seen.add(node);
              const target = node === document ? (document.body || document.documentElement) : node;
              if (target) {
                const t = target.innerText ?? target.textContent ?? '';
                if (t) parts.push(t);
              }
              let all = [];
              try { all = Array.from(node.querySelectorAll('*')); } catch {}
              for (const el of all) {
                if (el.shadowRoot) walk(el.shadowRoot);
              }
            };
            walk(root);
            return parts.join('\n');
          };
          if (sel) {
            const qRes = queryDeep(document, sel);
            if (!qRes.ok) return 'invalid_selector';
            const visibleEl = qRes.nodes.find(el => {
              if (!el || getComputedStyle(el).visibility !== 'visible' || getComputedStyle(el).display === 'none') return false;
              const r = el.getBoundingClientRect();
              return r.width > 0 && r.height > 0;
            });
            if (!visibleEl) return false;
          }
          if (needle) {
            const text = collectDeepText(document);
            if (!text.includes(needle)) return false;
          }
          return true;
        }, { sel: waitFor.selector || '', needle: waitFor.text || '' });
      } catch (err) {
        if (TRANSPORT_DISCONNECTED_RE.test(String(err?.message || err))) {
          throw err;
        }
        status = false;
      }
      if (status === 'invalid_selector') throw new Error('INVALID_WAIT_SELECTOR: Provide a valid CSS selector for waitFor.selector.');
      if (status === true) { matched = true; break; }
      await delay(150, undefined, { signal });
    }
    if (!matched) {
      throw new Error(`WAIT_TIMEOUT: waitFor condition was not satisfied within ${budgetMs}ms.`);
    }
  }

  if (waitFor.settled) {
    const settleDeadline = Math.min(deadline, Date.now() + 2_000);
    while (Date.now() <= settleDeadline) {
      signal?.throwIfAborted();
      ensureTransportAlive();
      let busy = false;
      try {
        busy = await page.evaluate(() => {
          if (typeof document.getAnimations !== 'function') return false;
          return document.getAnimations().some(anim => {
            if (anim.playState !== 'running') return false;
            const timing = anim.effect?.getComputedTiming?.();
            return timing && Number.isFinite(timing.endTime) && timing.endTime > 0 && timing.endTime < 5000;
          });
        });
      } catch (err) {
        if (TRANSPORT_DISCONNECTED_RE.test(String(err?.message || err))) {
          throw err;
        }
        busy = false;
      }
      if (!busy) break;
      await delay(80, undefined, { signal });
    }
  }

  if (waitFor.ms) {
    await delay(waitFor.ms, undefined, { signal });
  }
  return Math.round(performance.now() - started);
}

const directAnnotationSchema = z.object({
  selector: z.string().trim().min(1).max(300).optional().describe('CSS selector to highlight (e.g. "#price", ".btn-primary")'),
  box: z.object({
    x: z.number(),
    y: z.number(),
    width: z.number().positive(),
    height: z.number().positive(),
  }).optional().describe('Explicit viewport bounding box when no CSS selector is given'),
  label: z.string().trim().min(1).max(120).describe('Short UI review / bug annotation label'),
  severity: z.enum(['bug', 'warning', 'ok', 'info']).optional().describe('Color style: bug (red), warning (orange), ok (green), info (blue)'),
});

export function registerDirectBrowserTools({
  server,
  config,
  configFile,
  recoveryRoot,
  tasks,
  schemas: { startUrl, mockRouteSchema, viewportSchema, clipRectSchema, colorSchemeSchema, recordVideoSchema, humanizeSchema, attachTabSchema },
  compactDiagnostics,
  summarizeDiagnosticsCounts,
  tabPool: externalTabPool,
}) {
  const cachedProviderProbe = createCachedProviderProbe(
    candidate => probeNativeProvider({ ...candidate, configFile }).then(r => r.reachable),
    { negativeTtlMs: 30_000 },
  );
  const tabPool = externalTabPool ?? createEphemeralTabPool({ defaultTtlMs: DEFAULT_IDLE_TTL_MS, maxTtlMs: MAX_IDLE_TTL_MS, maxSessions: 24 });
  if (!externalTabPool) {
    tasks.signal?.addEventListener?.('abort', () => { void tabPool.closeAll(); }, { once: true });
  }

  /**
   * 统一的直连工具生命周期包装：创建 trace、选择并连接 stagehand-native 会话（或复用短生命周期 sessionId）、
   * 导航到 startUrl 并校验站点白名单、异常时安全关闭或按需保留 tab 并记录失败索引。
   */
  async function withDirectPairedSession({
    toolName,
    errorCode,
    startUrl: targetUrl,
    attachTab,
    sessionId: incomingSessionId,
    keepSession = false,
    sessionTtlMs,
    provider,
    lanePreset,
    laneHeaders,
    laneUrlPrefixes,
    mockRoutes,
    viewport,
    colorScheme,
    foreground = false,
    dialogPolicy,
    clearOriginStorage = false,
    waitFor,
    timeoutMs = 25_000,
    writeLeaseOrigin = null,
    shieldMode = null,
    standbyProfile = undefined,
    requiresUnshieldedWrites = false,
    readOnly = false,
    traceStartFields = {},
    extraSignal,
    extraMeta,
    execute,
  }) {
    const started = performance.now();
    const signal = AbortSignal.any([extraSignal, tasks.signal, AbortSignal.timeout(timeoutMs)]);
    const traceCtx = extractTraceContextFromMeta(extraMeta);
    const trace = await createBrowserTrace(recoveryRoot, { tool: toolName, ...traceCtx }).catch(() => null);
    let session;
    let selectedProviderName;
    let originLease = null;
    let activeSessionId = incomingSessionId || null;
    let checkedOutFromPool = false;
    let batchDispatched = false;
    let attachedTabInfo = null;
    try {
      const normalizedAttachTab = normalizeAttachTab(attachTab);
      if (normalizedAttachTab && activeSessionId) {
        throw Object.assign(
          new Error('INVALID_EXECUTION_SCOPE: sessionId and attachTab are mutually exclusive.'),
          { code: 'INVALID_EXECUTION_SCOPE' },
        );
      }
      if (normalizedAttachTab && clearOriginStorage) {
        throw Object.assign(
          new Error('INVALID_EXECUTION_SCOPE: clearOriginStorage cannot be used with attachTab on an existing user tab.'),
          { code: 'INVALID_EXECUTION_SCOPE' },
        );
      }
      const safeRead = readOnly && !normalizedAttachTab && !clearOriginStorage && !shieldMode
        && !mockRoutes && !lanePreset && !laneHeaders && !laneUrlPrefixes && !dialogPolicy;
      const recovery = activeSessionId && safeRead
        ? tabPool.takeRecovery(activeSessionId, { startUrl: targetUrl, provider, readOnly: true })
        : null;
      if (recovery) {
        provider = recovery.provider;
        activeSessionId = null;
      }
      const sessionRecovery = recovery && { previousSessionId: incomingSessionId, reason: recovery.reason };
      await trace?.record('task_started', {
        ...(sessionRecovery && { sessionRecovery }),
        tool: toolName,
        ...(targetUrl ? { url: safeTraceUrl(targetUrl) } : {}),
        ...(activeSessionId ? { sessionId: activeSessionId, sessionReused: true } : {}),
        ...(normalizedAttachTab ? { attachTab: normalizedAttachTab } : {}),
        ...(keepSession ? { keepSession: true } : {}),
        ...traceCtx,
        ...traceStartFields,
      });
      let selected;
      let nativeConnectMs = 0;
      let gotoMs = 0;
      let leaseWaitedMs = 0;
      let effectiveUrl = targetUrl;

      if (activeSessionId) {
        const incompatibleReuseOpts = [];
        if (Array.isArray(mockRoutes) && mockRoutes.length > 0) incompatibleReuseOpts.push('mockRoutes');
        if (clearOriginStorage) incompatibleReuseOpts.push('clearOriginStorage');
        if (lanePreset !== undefined) incompatibleReuseOpts.push('lanePreset');
        if (laneHeaders !== undefined) incompatibleReuseOpts.push('laneHeaders');
        if (laneUrlPrefixes !== undefined) incompatibleReuseOpts.push('laneUrlPrefixes');
        if (incompatibleReuseOpts.length > 0) {
          throw Object.assign(
            new Error(`SESSION_REUSE_OPTION_CONFLICT: Cannot apply ${incompatibleReuseOpts.join(', ')} when reusing an existing sessionId. Omit sessionId and pass startUrl to open a fresh shielded session.`),
            { code: 'SESSION_REUSE_OPTION_CONFLICT' },
          );
        }
        const checked = tabPool.checkout(activeSessionId, { provider, readOnly: safeRead, startUrl: targetUrl });
        checkedOutFromPool = true;
        if (requiresUnshieldedWrites && (checked.shieldMode === 'readonly' || checked.shieldMode === 'dryrun' || checked.shieldMode === 'authorized_write_gate')) {
          checkedOutFromPool = false;
          await tabPool.release(activeSessionId, { close: false }).catch(() => {});
          throw Object.assign(
            new Error(`SESSION_REUSE_OPTION_CONFLICT: Session "${activeSessionId}" has an active ${checked.shieldMode} network write shield and cannot execute real mutating writes. Omit sessionId and pass startUrl to open a clean writable tab.`),
            { code: 'SESSION_REUSE_OPTION_CONFLICT' },
          );
        }
        session = checked.session;
        selected = checked.selected;
        selectedProviderName = selected.name;
        const currentPageUrl = session.page.url();
        effectiveUrl = targetUrl || currentPageUrl;
        if (targetUrl) {
          assertAllowedPage(targetUrl);
        } else if (currentPageUrl) {
          assertAllowedPage(currentPageUrl);
        }
        if (writeLeaseOrigin) {
          const routeKey = writeLeaseOrigin === 'session'
            ? (() => { try { const u = new URL(effectiveUrl); return `${u.origin}${u.pathname}`; } catch { return 'default'; } })()
            : writeLeaseOrigin;
          try {
            originLease = await acquireCrossProcessLease({
              scope: 'browser-route',
              key: `${selected.name}:${routeKey}`,
              purpose: `${toolName}:${routeKey}`,
              ttlMs: Math.max(20_000, timeoutMs + 10_000),
              waitTimeoutMs: Math.min(15_000, Math.max(3_000, Math.floor(timeoutMs * 0.6))),
              signal,
              env: process.env,
            });
            leaseWaitedMs = originLease.waitedMs;
          } catch (leaseErr) {
            if (leaseErr?.code === 'LEASE_TIMEOUT' || leaseErr?.code === 'LEASE_BUSY') {
              const ownerPid = leaseErr.owner?.pid ? ` (owner pid=${leaseErr.owner.pid})` : '';
              throw Object.assign(
                new Error(`BROWSER_ORIGIN_BUSY: Another agent is currently mutating ${routeKey} on profile "${selected.name}"${ownerPid}. Retry shortly.`),
                { code: 'BROWSER_ORIGIN_BUSY', batch: { completedSteps: 0, effect: 'not_dispatched' } },
              );
            }
            throw leaseErr;
          }
        }
        if (viewport) await applyViewport(session.page, viewport);
        // 复用已有 Tab：仅当显式传入了与当前页面不同的 startUrl 时才重新导航，否则 0ms 跳过重命令！
        if (targetUrl && targetUrl !== currentPageUrl) {
          const tGoto = performance.now();
          const navigate = () => navigateWithHealing(session.page, targetUrl, {
            timeoutMs: 20_000,
            readState: () => session.page.evaluate(STANDARD_PROBE),
          });
          await (toolName === 'browser_batch' ? withBatchDeadline(signal, navigate) : navigate());
          assertAllowedPage(session.page.url());
          gotoMs = Math.round(performance.now() - tGoto);
        }
      } else if (normalizedAttachTab) {
        const latestConfig = (await readState(configFile).catch(() => null)) ?? config;
        const lane = await resolveLaneHeadersWithProfiles({
          configFile,
          browserProviders: latestConfig.browserProviders ?? [],
          legacyLanePresets: latestConfig.lanePresets,
          lanePreset,
          laneHeaders,
          laneUrlPrefixes,
          provider,
        });
        if (lane.provider && provider && lane.provider !== provider) {
          throw Object.assign(
            new Error(`LANE_PROVIDER_CONFLICT: The requested provider "${provider}" differs from the lane preset provider "${lane.provider}". Use the lane preset provider or omit provider when attaching to a tab.`),
            { code: 'LANE_PROVIDER_CONFLICT' },
          );
        }
        const normalizedMockRoutes = mockRoutes !== undefined ? normalizeMockRoutes(mockRoutes) : undefined;
        const resolved = await resolveAttachTabTarget({
          attachTab: normalizedAttachTab,
          provider: provider || lane.provider,
          startUrl: targetUrl,
          providers: latestConfig.browserProviders ?? [],
          listTabsForProvider: (candidate, opts) => listNativeBrowserTabs({ ...candidate, configFile }, opts),
          probeProvider: candidate => cachedProviderProbe(candidate),
          signal,
        });
        if (lane.provider && resolved.selected?.name && lane.provider !== resolved.selected.name) {
          throw Object.assign(
            new Error(`LANE_PROVIDER_CONFLICT: The resolved tab provider "${resolved.selected.name}" differs from the lane preset provider "${lane.provider}". Use a lane preset belonging to the same Chrome profile as the target tab.`),
            { code: 'LANE_PROVIDER_CONFLICT' },
          );
        }
        selected = resolved.selected;
        selectedProviderName = selected.name;
        effectiveUrl = resolved.liveUrl;
        attachedTabInfo = resolved.tab;
        assertAllowedPage(effectiveUrl);
        if (writeLeaseOrigin) {
          const routeKey = writeLeaseOrigin === 'session'
            ? (() => { try { const u = new URL(effectiveUrl); return `${u.origin}${u.pathname}`; } catch { return 'default'; } })()
            : writeLeaseOrigin;
          try {
            originLease = await acquireCrossProcessLease({
              scope: 'browser-route',
              key: `${selected.name}:${routeKey}`,
              purpose: `${toolName}:${routeKey}`,
              ttlMs: Math.max(20_000, timeoutMs + 10_000),
              waitTimeoutMs: Math.min(15_000, Math.max(3_000, Math.floor(timeoutMs * 0.6))),
              signal,
              env: process.env,
            });
            leaseWaitedMs = originLease.waitedMs;
          } catch (leaseErr) {
            if (leaseErr?.code === 'LEASE_TIMEOUT' || leaseErr?.code === 'LEASE_BUSY') {
              const ownerPid = leaseErr.owner?.pid ? ` (owner pid=${leaseErr.owner.pid})` : '';
              throw Object.assign(
                new Error(`BROWSER_ORIGIN_BUSY: Another agent is currently mutating ${routeKey} on profile "${selected.name}"${ownerPid}. Retry shortly.`),
                { code: 'BROWSER_ORIGIN_BUSY', batch: { completedSteps: 0, effect: 'not_dispatched' } },
              );
            }
            throw leaseErr;
          }
        }
        const tConn = performance.now();
        session = await connectStagehandNative({
          name: selected.name,
          profileDirectoryName: selected.profileDirectoryName,
          configFile,
          attachTab: resolved.attachTab,
          background: !foreground,
          ...(foreground && { foreground: true }),
          ...(dialogPolicy && { dialogPolicy }),
          ...(viewport && { viewport }),
          ...(colorScheme && { colorScheme }),
          ...(lane.headers && { laneHeaders: lane.headers }),
          ...(lane.lanePreset && { lanePreset: lane.lanePreset }),
          ...(lane.urlPrefixes && { laneUrlPrefixes: lane.urlPrefixes }),
          ...(normalizedMockRoutes && { mockRoutes: normalizedMockRoutes }),
        }, { signal });
        nativeConnectMs = Math.round(performance.now() - tConn);
        if (session.attachedTab) attachedTabInfo = { ...resolved.tab, ...session.attachedTab, provider: selected.name };
        const liveUrl = (typeof session.page.evaluate === 'function'
          ? await session.page.evaluate(() => String(location.href || '')).catch(() => '')
          : '') || session.page.url() || effectiveUrl;
        effectiveUrl = liveUrl;
        assertAllowedPage(effectiveUrl);
        gotoMs = 0;
      } else {
        if (!targetUrl) {
          throw new Error(`${toolName} requires startUrl, an active sessionId, or attachTab.`);
        }
        const latestConfig = (await readState(configFile).catch(() => null)) ?? config;
        const lane = await resolveLaneHeadersWithProfiles({
          configFile,
          browserProviders: latestConfig.browserProviders ?? [],
          legacyLanePresets: latestConfig.lanePresets,
          lanePreset,
          laneHeaders,
          laneUrlPrefixes,
          provider,
        });
        if (lane.provider && provider && lane.provider !== provider) {
          throw Object.assign(
            new Error(`LANE_PROVIDER_CONFLICT: The requested provider "${provider}" differs from the lane preset provider "${lane.provider}". Use the lane preset provider or omit provider.`),
            { code: 'LANE_PROVIDER_CONFLICT' },
          );
        }
        const normalizedMockRoutes = mockRoutes !== undefined ? normalizeMockRoutes(mockRoutes) : undefined;
        const choice = await selectReachableSession(
          targetUrl, 'existing', provider || lane.provider, latestConfig.browserProviders ?? [],
          cachedProviderProbe,
        );
        selected = choice.session;
        if (recovery && (selected?.name !== recovery.provider || selected.profileDirectoryName !== recovery.profileDirectoryName)) {
          throw Object.assign(new Error('Recovery requires the original Chrome profile.'), { code: 'SESSION_REUSE_OPTION_CONFLICT' });
        }
        if (!selected || selected.transport !== 'stagehand-native') {
          throw new Error(`${toolName} requires a paired stagehand-native Chrome profile.`);
        }
        assertAllowedPage(targetUrl);
        if (choice.fellBackFrom) {
          await trace?.record('provider_failover', { from: choice.fellBackFrom, to: selected.name }).catch(() => {});
        }
        selectedProviderName = selected.name;
        if (writeLeaseOrigin) {
          try {
            originLease = await acquireCrossProcessLease({
              scope: 'browser-route',
              key: `${selected.name}:${writeLeaseOrigin}`,
              purpose: `${toolName}:${writeLeaseOrigin}`,
              ttlMs: Math.max(20_000, timeoutMs + 10_000),
              waitTimeoutMs: Math.min(15_000, Math.max(3_000, Math.floor(timeoutMs * 0.6))),
              signal,
              env: process.env,
            });
            leaseWaitedMs = originLease.waitedMs;
            if (leaseWaitedMs > 50) {
              await trace?.record('origin_lease_waited', {
                provider: selected.name,
                target: writeLeaseOrigin,
                waitedMs: leaseWaitedMs,
              }).catch(() => {});
            }
          } catch (leaseErr) {
            if (leaseErr?.code === 'LEASE_TIMEOUT' || leaseErr?.code === 'LEASE_BUSY') {
              const ownerPid = leaseErr.owner?.pid ? ` (owner pid=${leaseErr.owner.pid})` : '';
              throw Object.assign(
                new Error(`BROWSER_ORIGIN_BUSY: Another agent is currently mutating ${writeLeaseOrigin} on profile "${selected.name}"${ownerPid}. Retry shortly.`),
                { code: 'BROWSER_ORIGIN_BUSY', batch: { completedSteps: 0, effect: 'not_dispatched' } },
              );
            }
            throw leaseErr;
          }
        }
        const tConn = performance.now();
        session = await connectStagehandNative({
          name: selected.name,
          profileDirectoryName: selected.profileDirectoryName,
          configFile,
          background: !foreground,
          ...(foreground && { foreground: true }),
          ...(dialogPolicy && { dialogPolicy }),
          ...(viewport && { viewport }),
          ...(colorScheme && { colorScheme }),
          ...(lane.headers && { laneHeaders: lane.headers }),
          ...(lane.lanePreset && { lanePreset: lane.lanePreset }),
          ...(lane.urlPrefixes && { laneUrlPrefixes: lane.urlPrefixes }),
          ...(normalizedMockRoutes && { mockRoutes: normalizedMockRoutes }),
          ...(standbyProfile ? { standbyProfile } : {}),
          enableStandbyTab: process.env.AAP_BROWSER_STANDBY_TAB !== '0',
        }, { signal });
        nativeConnectMs = Math.round(performance.now() - tConn);

        const tGoto = performance.now();
        const navigate = () => navigateWithHealing(session.page, targetUrl, {
          timeoutMs: 20_000,
          readState: () => session.page.evaluate(STANDARD_PROBE),
        });
        await (toolName === 'browser_batch' ? withBatchDeadline(signal, navigate) : navigate());
        if (clearOriginStorage && targetUrl) {
          const origin = new URL(targetUrl).origin;
          await session.page.sendCDP('Storage.clearDataForOrigin', { origin, storageTypes: 'all' }).catch(() => {});
          await session.page.evaluate(async () => {
            try { window.localStorage.clear(); } catch {}
            try { window.sessionStorage.clear(); } catch {}
            try {
              if (typeof indexedDB !== 'undefined' && typeof indexedDB.databases === 'function') {
                const dbs = await indexedDB.databases();
                await Promise.all(dbs.map(db => db?.name ? new Promise(resolve => {
                  const req = indexedDB.deleteDatabase(db.name);
                  req.onsuccess = req.onerror = req.onblocked = () => resolve();
                  setTimeout(resolve, 1500);
                }) : Promise.resolve()));
              }
            } catch {}
          }).catch(() => {});
          await (toolName === 'browser_batch' ? withBatchDeadline(signal, navigate) : navigate());
        }
        gotoMs = Math.round(performance.now() - tGoto);
      }

      const waitMs = waitFor ? await runDirectWaitFor(session.page, waitFor, signal, session) : 0;

      const closeSession = async (keepOpen = false, { forceClose = false } = {}) => {
        const s = session;
        session = null;
        if (!s) return undefined;
        if (checkedOutFromPool && activeSessionId) {
          checkedOutFromPool = false;
          if (keepSession && !forceClose) {
            return await tabPool.release(activeSessionId, { close: false, ttlMs: sessionTtlMs });
          }
          return await tabPool.release(activeSessionId, { close: true });
        }
        if (keepSession && !keepOpen && !forceClose) {
          const reg = await tabPool.register({ session: s, selected, ttlMs: sessionTtlMs, shieldMode, recoveryUrl: safeRead ? targetUrl : undefined });
          activeSessionId = reg.sessionId;
          return { status: 'kept_alive', sessionId: reg.sessionId, idleTtlMs: reg.idleTtlMs, expiresAt: reg.expiresAt };
        }
        return await s.finish(keepOpen);
      };

      return await execute({
        session,
        selected,
        effectiveUrl,
        attachedTab: attachedTabInfo,
        sessionReused: checkedOutFromPool,
        sessionRecovery,
        getSessionId: () => activeSessionId,
        markBatchDispatched: () => { batchDispatched = true; },
        trace,
        traceCtx,
        started,
        leaseWaitedMs,
        nativeConnectMs,
        gotoMs,
        waitMs,
        closeSession,
        signal,
      });
    } catch (error) {
      let tabCleanup;
      let retainedSessionId = null;
      if (checkedOutFromPool && activeSessionId) {
        checkedOutFromPool = false;
        const canKeepAlive = keepSession && !error?.dispatchUncertain;
        tabCleanup = await tabPool.release(activeSessionId, { close: !canKeepAlive, ttlMs: sessionTtlMs }).catch(() => ({ status: 'unverified' }));
        if (canKeepAlive && tabCleanup?.status === 'kept_alive') retainedSessionId = activeSessionId;
        session = null;
      } else if (session) {
        tabCleanup = await session.finish(false).catch(() => ({ status: 'unverified' }));
      }
      const elapsedMs = Math.round(performance.now() - started);
      const detail = String(error.message || error);
      const isAuthRedirect = /AUTH_REDIRECT_REQUIRED:/i.test(detail);
      const code = isAuthRedirect ? 'USER_ACCESS_REQUIRED'
        : typeof error?.code === 'string' && /^[A-Z][A-Z0-9_]+$/.test(error.code) ? error.code
        : browserExecutionErrorCode(detail);
      const baseEffect = error.batch?.effect ?? (batchDispatched ? 'unknown' : 'not_dispatched');
      const effect = batchDispatched && baseEffect === 'not_dispatched' ? 'unknown' : baseEffect;
      // A lost write receipt has no authoritative failure code.
      const failureCode = code ?? (effect === 'unknown' ? undefined : errorCode);
      const errorSummary = detail.replace(/\s+/g, ' ').trim().slice(0, 180);
      await trace?.record('task_failed', {
        tool: toolName,
        provider: selectedProviderName,
        elapsedMs,
        errorCode: failureCode ?? errorCode,
        ...(toolName === 'browser_batch' && { effect }),
        detail: detail.slice(0, 300),
        tabCleanup: tabCleanup?.status,
      }).catch(() => {});
      if (trace) {
        await appendBrowserTraceIndex(recoveryRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: toolName,
          ok: false,
          elapsedMs,
          provider: selectedProviderName,
          url: safeTraceUrl(targetUrl || ''),
          errorCode: failureCode ?? errorCode,
          ...(toolName === 'browser_batch' && { effect }),
          ...(errorSummary && { errorSummary }),
        }).catch(() => {});
      }
      const structuredErr = isAuthRedirect
        ? {
            code: 'USER_ACCESS_REQUIRED',
            stage: 'access',
            message: detail.replace(/^.*AUTH_REDIRECT_REQUIRED:\s*/i, ''),
            effect,
            recovery: {
              mode: 'human',
              action: 'Sign in to the required SSO page in the selected Chrome Profile.',
            },
          }
        : undefined;
      return {
        isError: true,
        content: [{ type: 'text', text: isAuthRedirect ? JSON.stringify({ error: structuredErr }) : detail }],
        structuredContent: {
          ...(trace && { traceId: trace.id }),
          ...(structuredErr ? { error: structuredErr } : {}),
          ...(failureCode && { code: failureCode }),
          ...(Array.isArray(error?.candidates) ? { candidates: error.candidates } : {}),
          ...(retainedSessionId ? {
            sessionId: retainedSessionId,
            sessionHealth: 'ready',
            ...(tabCleanup?.idleTtlMs ? { sessionTtlMs: tabCleanup.idleTtlMs } : {}),
            ...(tabCleanup?.expiresAt ? { sessionExpiresAt: new Date(tabCleanup.expiresAt).toISOString() } : {}),
          } : {}),
          ...(tabCleanup && { tabCleanup }),
          ...(toolName === 'browser_batch' && { completedSteps: 0, ...error.batch, effect, message: detail }),
        },
      };
    } finally {
      await originLease?.release().catch(() => {});
    }
  }

  server.registerTool('browser_profiles', {
    description: [
      'Read-only discovery of local browser profiles and live pairing status (no LLM, no browser tab opened).',
      'USE FOR: checking configured provider names in providers, and finding local browser profiles that have no provider mapping in discoveredProfiles.',
      'DO NOT USE FOR: opening pages or mutating profile configuration.',
    ].join(' '),
    inputSchema: {},
  }, async (_args, extra) => {
    const started = performance.now();
    const traceCtx = extractTraceContextFromMeta(extra?._meta);
    const trace = await createBrowserTrace(recoveryRoot, { tool: 'browser_profiles', ...traceCtx }).catch(() => null);
    try {
      const latestConfig = (await readState(configFile)) ?? config;
      const configuredProviders = await describeNativeProviders(configFile, latestConfig.browserProviders ?? []);
      const providers = configuredProviders.filter(item => item.enabled !== false);
      const profileNames = await readChromeProfileNames();
      const discoveredProfiles = listUnregisteredChromeProfiles(configuredProviders, profileNames);
      const list = await Promise.all(providers.map(async item => {
        const files = nativeFiles(configFile, item.name);
        const binding = await readState(files.pairing);
        const probed = binding
          ? await probeNativeProvider({ ...item, configFile }).catch(() => ({ reachable: false }))
          : { reachable: false };
        return {
          provider: item.name,
          displayName: item.displayName || profileNames[item.profileDirectoryName] || item.profileDirectoryName,
          profileDirectoryName: item.detectedProfile || item.profileDirectoryName,
          default: item.default === true,
          ...(item.explicitOnly === true ? { explicitOnly: true } : {}),
          transport: item.transport || 'stagehand-native',
          paired: Boolean(binding),
          online: Boolean(probed.reachable),
          origins: ['*'],
        };
      }));
      const elapsedMs = Math.round(performance.now() - started);
      await trace?.record('browser_profiles', {
        providerCount: list.length,
        onlineCount: list.filter(p => p.online).length,
        elapsedMs,
      }).catch(() => {});
      if (trace) {
        await appendBrowserTraceIndex(recoveryRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'browser_profiles',
          ok: true,
          elapsedMs,
          providerCount: list.length,
          onlineCount: list.filter(p => p.online).length,
        }).catch(() => {});
      }
      const output = { providers: list, discoveredProfiles, elapsedMs, ...(trace && { traceId: trace.id }) };
      return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - started);
      const message = String(err?.message || err);
      await trace?.record('task_failed', { tool: 'browser_profiles', detail: message.slice(0, 300), elapsedMs }).catch(() => {});
      if (trace) {
        await appendBrowserTraceIndex(recoveryRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'browser_profiles',
          ok: false,
          elapsedMs,
          errorCode: 'BROWSER_PROFILES_FAILED',
          errorSummary: message.slice(0, 180),
        }).catch(() => {});
      }
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: false, error: { code: 'BROWSER_PROFILES_FAILED', message }, ...(trace && { traceId: trace.id }) },
      };
    }
  });

  server.registerTool('browser_tabs', {
    description: [
      'Read-only listing of currently open browser tabs in online paired Chrome profile(s) (< 100ms, zero LLM, does not attach or modify any tab).',
      'USE FOR: discovering user-opened tabs (tabId, windowId, title, url, active, groupTitle, attachable) before explicitly passing attachTab to browser_task / browser_extract / browser_inspect / browser_batch.',
      'DO NOT USE FOR: mutating tabs or reading page DOM content.',
    ].join(' '),
    inputSchema: {
      provider: z.string().max(100).optional().describe('Optional paired Chrome profile name to inspect (defaults to all online paired profiles).'),
      query: z.string().trim().min(1).max(200).optional().describe('Optional case-insensitive substring filter matching tab URL or title.'),
      includeAapGroup: z.boolean().optional().describe('Include tabs inside the AAP automation tab group (default false).'),
    },
  }, async ({ provider, query, includeAapGroup = false } = {}, extra) => {
    const started = performance.now();
    const traceCtx = extractTraceContextFromMeta(extra?._meta);
    const trace = await createBrowserTrace(recoveryRoot, { tool: 'browser_tabs', ...traceCtx }).catch(() => null);
    try {
      const latestConfig = (await readState(configFile).catch(() => null)) ?? config;
      const providers = (latestConfig.browserProviders ?? []).filter(
        item => item && item.enabled !== false && item.transport === 'stagehand-native',
      );
      const targets = provider
        ? providers.filter(item => item.name === provider)
        : [...providers].sort((a, b) => Number(b.default === true) - Number(a.default === true));
      if (provider && targets.length === 0) {
        throw Object.assign(new Error(`Paired Chrome profile "${provider}" is not configured or not enabled.`), { code: 'PROFILE_UNAVAILABLE' });
      }
      const tabsOut = [];
      const profileSummaries = [];
      const needle = query ? query.toLowerCase() : '';
      const signal = AbortSignal.any([extra.signal, tasks.signal, AbortSignal.timeout(8_000)]);
      await Promise.all(targets.map(async item => {
        const reachable = await cachedProviderProbe(item).catch(() => false);
        if (!reachable) {
          profileSummaries.push({ provider: item.name, online: false, tabCount: 0 });
          return;
        }
        try {
          const listed = await listNativeBrowserTabs({ ...item, configFile }, { signal });
          const rawTabs = Array.isArray(listed?.tabs) ? listed.tabs : [];
          const filtered = rawTabs.filter(t => {
            if (!includeAapGroup && t.inAapGroup) return false;
            if (needle) {
              const hay = `${t.title || ''}\n${t.url || ''}`.toLowerCase();
              if (!hay.includes(needle)) return false;
            }
            return true;
          }).map(t => ({ provider: item.name, ...t }));
          tabsOut.push(...filtered);
          profileSummaries.push({ provider: item.name, online: true, tabCount: filtered.length });
        } catch (err) {
          profileSummaries.push({
            provider: item.name,
            online: true,
            tabCount: 0,
            error: String(err?.message || err),
            ...(err?.code ? { code: err.code } : {}),
          });
        }
      }));
      tabsOut.sort((a, b) =>
        Number(b.inFocusedWindow === true) - Number(a.inFocusedWindow === true)
        || Number(b.active === true) - Number(a.active === true)
        || String(a.provider || '').localeCompare(String(b.provider || ''))
        || (a.windowId - b.windowId)
        || (a.index - b.index),
      );
      const elapsedMs = Math.round(performance.now() - started);
      await trace?.record('browser_tabs', {
        provider: provider || 'all',
        tabCount: tabsOut.length,
        elapsedMs,
      }).catch(() => {});
      if (trace) {
        await appendBrowserTraceIndex(recoveryRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'browser_tabs',
          ok: true,
          elapsedMs,
          provider: provider || 'all',
        }).catch(() => {});
      }
      const output = {
        ok: true,
        count: tabsOut.length,
        tabs: tabsOut,
        profiles: profileSummaries,
        elapsedMs,
        ...(trace && { traceId: trace.id }),
      };
      return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
    } catch (err) {
      const elapsedMs = Math.round(performance.now() - started);
      const message = String(err?.message || err);
      const code = err?.code || 'BROWSER_TABS_FAILED';
      await trace?.record('task_failed', { tool: 'browser_tabs', detail: message.slice(0, 300), elapsedMs }).catch(() => {});
      if (trace) {
        await appendBrowserTraceIndex(recoveryRoot, {
          traceId: trace.id,
          ...traceCtx,
          tool: 'browser_tabs',
          ok: false,
          elapsedMs,
          errorCode: code,
          errorSummary: message.slice(0, 180),
        }).catch(() => {});
      }
      return {
        isError: true,
        content: [{ type: 'text', text: message }],
        structuredContent: { ok: false, error: { code, message }, ...(trace && { traceId: trace.id }) },
      };
    }
  });

  server.registerTool('browser_extract', {
    description: [
      'Fast read-only single-page content, Shadow DOM/Iframe interactive map (includeInteractive=true), selector extractor, & programmable read-only probe (~0.2-0.6s, zero internal LLM).',
      'USE FOR: reading authenticated internal pages (including Shadow DOM >>> selectors and same-origin iframes), running safe read-only JS probes with CDP network write-shield (probe), and extracting interactive controls before browser_batch (pass keepSession=true or sessionTtlMs for a reusable sessionId, default 180s).',
      'DO NOT USE FOR: multi-step unfamiliar exploration (use browser_task) or DevTools video recording.',
      'BOUNDARIES: strictly read-only (probe enforces CDP 403 write-shield + credential redaction); auto-closes the tab unless keepSession=true or sessionTtlMs is set (default 180s idle auto-reclaim).',
    ].join(' '),
    inputSchema: {
      startUrl: startUrl.optional().describe('HTTP or HTTPS page to read (optional when reusing an existing sessionId or attaching an open user tab via attachTab).'),
      ...(attachTabSchema ? { attachTab: attachTabSchema.optional().describe('Opt-in: attach to an already-open user tab in-place without opening a new tab, changing its tab group/position, or closing it on finish. Accepts tabId, "active", or { tabId?, active?, url?, urlContains?, titleContains?, windowId? }.') } : {}),
      sessionId: z.string().trim().min(4).max(64).optional().describe('Reuse an active ephemeral tab session returned by a previous keepSession=true or sessionTtlMs call (zero reopen/navigation overhead).'),
      keepSession: z.boolean().optional().describe('Keep the tab alive in memory for immediate reuse (auto-reclaimed after idle TTL, default 180s; defaults to true when sessionTtlMs is provided, otherwise false).'),
      sessionTtlMs: z.number().int().min(MIN_IDLE_TTL_MS).max(MAX_IDLE_TTL_MS).optional().describe('Custom idle auto-reclaim TTL in ms (default 180000 = 180s; range 5000..7200000 = 5s..2h). Setting sessionTtlMs enables keepSession unless keepSession=false.'),
      provider: z.string().max(100).optional().describe('Registered Chrome profile provider name (defaults to default provider).'),
      selectors: z.union([
        z.array(z.string().trim().min(1).max(300)).max(20),
        z.record(z.string().min(1).max(64), z.string().trim().min(1).max(300)).refine(obj => Object.keys(obj).length <= 20, {
          message: 'selectors map accepts at most 20 entries.',
        }),
      ]).optional().describe('Optional CSS selectors (array of selectors or {label: selector} map; supports >>> Shadow DOM pierce) whose matched elements text/href/value will be extracted.'),
      frame: z.string().trim().min(1).max(300).optional().describe('Optional same-origin iframe CSS selector to scope extraction/probe.'),
      pierceShadow: z.boolean().optional().describe('Traverse open Shadow DOM roots for selectors and interactive map (default true).'),
      includeIframes: z.boolean().optional().describe('Traverse same-origin iframes in interactive map / snapshot (default true).'),
      probe: z.string().trim().min(1).max(4096).optional().describe('Optional read-only JavaScript probe expression/function receiving helpers ({ queryDeep, queryAllDeep, table, text, frames, doc }). Automatically shielded by CDP 403 write-block and credential redaction.'),
      probeTimeoutMs: z.number().int().min(200).max(10_000).optional().describe('Timeout in ms for read-only probe execution (default 3000).'),
      readOnlyNetworkShield: z.boolean().optional().describe('Explicitly enforce CDP 403 read-only write-shield on all POST/PUT/PATCH/DELETE mutations (auto-enabled whenever probe is supplied).'),
      maxTextChars: z.number().int().min(200).max(50_000).optional().describe('Maximum characters of page body innerText to return. Defaults to 8000.'),
      includeSnapshot: z.boolean().optional().describe('Also include the Stagehand accessibility snapshot tree. Defaults to false.'),
      includeInteractive: z.boolean().optional().describe('Return a compact list of visible interactive controls (piercing Shadow DOM & same-origin iframes) with stable selectors and semantic targets for direct browser_batch execution.'),
      maxInteractive: z.number().int().min(10).max(200).optional().describe('Maximum interactive elements to return when includeInteractive is true (default 80).'),
      lanePreset: z.string().trim().min(1).max(120).optional().describe('Optional lane preset name in local.json.'),
      laneHeaders: z.record(z.string().max(128), z.string().max(1024)).optional().describe('Optional task-scoped HTTP routing headers.'),
      laneUrlPrefixes: z.array(z.string()).min(1).max(16).optional().describe('Absolute HTTP(S) URL prefixes for scoped lane headers.'),
      mockRoutes: z.array(mockRouteSchema).min(1).max(20).optional().describe('Optional task-scoped API mocks & response rewriters via CDP Fetch + host VM sandbox (supports URL + headers + body composite matching, stage: "request"|"response"|"both", and JS handler code).'),
      viewport: viewportSchema.optional().describe('Optional emulated viewport size & mobile flag.'),
      colorScheme: colorSchemeSchema.optional().describe('Optional emulated prefers-color-scheme ("light" or "dark").'),
      foreground: z.boolean().optional().describe('Explicitly activate the task tab in the foreground (default false).'),
      dialogPolicy: z.enum(['accept', 'dismiss']).optional().describe('Default action for native dialogs (default "accept").'),
      waitFor: directWaitForSchema.optional().describe('Optional SPA readiness wait before extraction (selector, visible text, CSS animation settled, or ms pause).'),
    },
  }, async ({ startUrl: targetUrl, attachTab, sessionId, keepSession, sessionTtlMs, provider, selectors: rawSelectors = [], frame, pierceShadow = true, includeIframes = true, probe, probeTimeoutMs, readOnlyNetworkShield, maxTextChars = 8000, includeSnapshot = false, includeInteractive = false, maxInteractive = 80, lanePreset, laneHeaders, laneUrlPrefixes, mockRoutes, viewport, colorScheme, foreground = false, dialogPolicy, waitFor }, extra) => {
    const effectiveKeepSession = keepSession !== undefined ? Boolean(keepSession) : sessionTtlMs !== undefined;
    const selectorEntries = Array.isArray(rawSelectors)
      ? rawSelectors.map(sel => ({ key: sel, sel }))
      : (rawSelectors && typeof rawSelectors === 'object'
        ? Object.entries(rawSelectors).map(([key, sel]) => ({ key, sel }))
        : []);
    if (probe !== undefined) {
      try {
        validateReadOnlyProbeCode(probe);
      } catch (err) {
        const payload = { ok: false, code: err.code || 'READ_ONLY_PROBE_REJECTED', message: err.message };
        return { isError: true, content: [{ type: 'text', text: err.message }], structuredContent: payload };
      }
    }
    const shieldEnabled = Boolean(readOnlyNetworkShield || probe);
    // Fail-Closed：复用既有 sessionId 时无法热插拔 CDP Fetch 只读写熔断盾或 mockRoutes，直接报错拒绝，绝不静默降级或谎报盾已开启
    if (sessionId) {
      const conflicts = [];
      if (readOnlyNetworkShield) conflicts.push('readOnlyNetworkShield');
      if (probe) conflicts.push('probe (requires CDP readOnlyNetworkShield)');
      if (Array.isArray(mockRoutes) && mockRoutes.length > 0) conflicts.push('mockRoutes');
      if (conflicts.length > 0) {
        const msg = `SESSION_REUSE_OPTION_CONFLICT: Cannot use ${conflicts.join(', ')} with an existing sessionId because CDP network shields cannot be hot-plugged onto a reused tab. Omit sessionId and pass startUrl to open a fresh shielded session.`;
        return {
          isError: true,
          content: [{ type: 'text', text: msg }],
          structuredContent: { ok: false, code: 'SESSION_REUSE_OPTION_CONFLICT', message: msg },
        };
      }
    }
    const effectiveMockRoutes = shieldEnabled
      ? buildReadOnlyNetworkShieldRoutes({ existingMockRoutes: mockRoutes })
      : mockRoutes;
    return await withDirectPairedSession({
      toolName: 'browser_extract',
      errorCode: 'BROWSER_EXTRACT_FAILED',
      startUrl: targetUrl,
      attachTab,
      sessionId,
      keepSession: effectiveKeepSession,
      sessionTtlMs,
      provider,
      lanePreset,
      laneHeaders,
      laneUrlPrefixes,
      mockRoutes: effectiveMockRoutes,
      readOnly: true,
      shieldMode: shieldEnabled ? 'readonly' : (Array.isArray(mockRoutes) && mockRoutes.length > 0 ? 'mock' : null),
      standbyProfile: shieldEnabled && !(Array.isArray(mockRoutes) && mockRoutes.length > 0) ? 'readonly-shield' : undefined,
      viewport,
      colorScheme,
      foreground,
      dialogPolicy,
      waitFor,
      timeoutMs: waitFor?.timeoutMs ? Math.min(45_000, 25_000 + waitFor.timeoutMs) : 25_000,
      extraSignal: extra.signal,
      extraMeta: extra?._meta,
      traceStartFields: {
        selectorCount: selectorEntries.length,
        includeSnapshot,
        includeInteractive,
        hasProbe: Boolean(probe),
        ...(frame ? { frame } : {}),
        ...(shieldEnabled ? { readOnlyNetworkShield: true } : {}),
        hasWaitFor: Boolean(waitFor),
        hasLaneHeaders: Boolean(lanePreset || laneHeaders),
        hasMockRoutes: Boolean(mockRoutes?.length),
        ...(viewport && { viewport }),
        ...(colorScheme && { colorScheme }),
      },
      execute: async ({ session, selected, attachedTab, sessionReused, sessionRecovery, getSessionId, trace, traceCtx, started, nativeConnectMs, gotoMs, waitMs, closeSession, signal }) => {
        assertAllowedPage(session.page.url());
        const tEval = performance.now();
        const extracted = await evaluateWithContextHeal(session.page, ({ entries: selList, limit, frameSel, pierce }) => {
          const splitDeep = s => String(s || '').split(/\s*>>>\s*/).map(x => x.trim()).filter(Boolean);
          const queryAllDeep = (root, sel) => {
            const parts = splitDeep(sel);
            if (!parts.length || !root) return [];
            if (parts.length > 1) {
              let roots = [root];
              const out = [];
              for (let i = 0; i < parts.length; i++) {
                const next = [];
                for (const r of roots) {
                  let matches = [];
                  try { matches = Array.from(r.querySelectorAll(parts[i])); } catch {}
                  for (const el of matches) {
                    if (i === parts.length - 1) out.push(el);
                    else if (el.shadowRoot) next.push(el.shadowRoot);
                  }
                }
                roots = next;
                if (!roots.length) break;
              }
              return out;
            }
            let direct = [];
            try { direct = Array.from(root.querySelectorAll(parts[0])); } catch {}
            if (!pierce || direct.length > 0) return direct;
            const out = [];
            const seen = new Set();
            const walk = node => {
              let all = [];
              try { all = Array.from(node.querySelectorAll('*')); } catch {}
              for (const el of all) {
                if (!el.shadowRoot) continue;
                try {
                  for (const m of el.shadowRoot.querySelectorAll(parts[0])) {
                    if (!seen.has(m)) { seen.add(m); out.push(m); }
                  }
                } catch {}
                walk(el.shadowRoot);
              }
            };
            walk(root);
            return out;
          };
          let doc = document;
          if (frameSel) {
            const frameEl = queryAllDeep(document, frameSel)[0];
            if (!frameEl || String(frameEl.tagName || '').toLowerCase() !== 'iframe') {
              throw new Error(`EXTRACT_FRAME_NOT_FOUND: No iframe matched "${frameSel}".`);
            }
            let frameDoc = null;
            try { frameDoc = frameEl.contentDocument; } catch {}
            if (!frameDoc) throw new Error(`EXTRACT_CROSS_ORIGIN_FRAME: Cannot access cross-origin iframe "${frameSel}".`);
            doc = frameDoc;
          }
          const title = doc.title || document.title || '';
          const rawText = (doc.body?.innerText || '').trim();
          const text = rawText.length > limit ? rawText.slice(0, limit) : rawText;
          const matches = {};
          for (const { key, sel } of selList) {
            const nodes = queryAllDeep(doc, sel).slice(0, 20);
            matches[key] = nodes.map(el => ({
              tag: el.tagName.toLowerCase(),
              text: (el.textContent || '').trim().slice(0, 500),
              ...(el.tagName === 'A' && el.href ? { href: el.href } : {}),
              ...('value' in el && typeof el.value === 'string' && el.value && el.type !== 'password' ? { value: el.value.slice(0, 500) } : {}),
            }));
          }
          const hasPasswordField = Boolean(doc.querySelector('input[type="password"]'));
          const hasOtpField = Boolean(doc.querySelector('input[autocomplete="one-time-code"],input[name*="otp" i],input[name*="mfa" i],input[id*="otp" i],input[id*="mfa" i]'));
          const gateText = `${title}\n${rawText.slice(0, 1500)}`;
          const looksLikeGateText = /(?:sign\s*in|log\s*in|login|two[- ]factor|2fa|mfa|one[- ]time\s*(?:code|password)|session\s*expired|captcha|verify\s*you\s*are\s*human|会话(?:已)?过期|请(?:重新)?登录|双因素|二次验证|动态口令|验证码)/i.test(gateText);
          const accessGate = (hasPasswordField && looksLikeGateText) || (hasOtpField && looksLikeGateText)
            ? {
                detected: true,
                code: 'USER_ACCESS_REQUIRED',
                reason: hasOtpField ? 'mfa_or_otp_gate' : 'login_gate',
                recovery: 'Page presents a login or MFA access gate. Ask the human to sign in in the paired Chrome profile rather than entering credentials automatically.',
              }
            : undefined;
          return {
            title,
            url: location.href,
            text,
            truncated: rawText.length > limit,
            totalTextChars: rawText.length,
            matches,
            ...(accessGate ? { accessGate } : {}),
          };
        }, { entries: selectorEntries, limit: maxTextChars, frameSel: frame || '', pierce: pierceShadow }, { signal });
        assertAllowedPage(extracted.url);
        const extractMs = Math.round(performance.now() - tEval);

        let probeOut;
        let probeMs = 0;
        if (probe) {
          const tProbe = performance.now();
          probeOut = await executeReadOnlyProbe(session.page, probe, {
            frame: frame || '',
            timeoutMs: probeTimeoutMs,
            signal,
          });
          probeMs = Math.round(performance.now() - tProbe);
        }

        let interactiveMap;
        let interactiveMs = 0;
        if (includeInteractive) {
          const tInt = performance.now();
          interactiveMap = await evaluateWithContextHeal(session.page, extractInteractiveMapInPage, {
            maxElements: maxInteractive,
            pierceShadow,
            includeIframes,
          }, { signal });
          interactiveMs = Math.round(performance.now() - tInt);
        }

        let snapshot;
        let snapshotMs = 0;
        if (includeSnapshot) {
          const tSnap = performance.now();
          assertAllowedPage(session.page.url());
          snapshot = compactSnapshot((await session.page.snapshot({ includeIframes: Boolean(includeIframes) })).formattedTree);
          snapshotMs = Math.round(performance.now() - tSnap);
        }
        const liveExtractUrl = (typeof session.page.evaluate === 'function'
          ? await session.page.evaluate(() => String(location.href || '')).catch(() => '')
          : '') || session.page.url();
        if (liveExtractUrl !== extracted.url) throw new Error('The page navigated during extraction. Retry against the intended page.');

        const rawDiagnostics = await session.getDiagnostics?.();
        const pageTelemetry = await session.page.evaluate(capturePageStateTelemetryInPage).catch(() => null);
        const blockedWrites = shieldEnabled ? extractReadOnlyBlockedWrites(rawDiagnostics) : [];
        const diagnostics = compactDiagnostics(rawDiagnostics);
        const runtimeContract = rawDiagnostics && (
          (rawDiagnostics.failedRequests?.length || 0) > 0
          || (rawDiagnostics.pageErrors?.length || 0) > 0
          || (rawDiagnostics.consoleErrors?.length || 0) > 0
        ) ? {
          failedRequestsCount: rawDiagnostics.failedRequests?.length || 0,
          failedRequests: (rawDiagnostics.failedRequests || []).slice(-6),
          pageErrorsCount: rawDiagnostics.pageErrors?.length || 0,
          pageErrors: (rawDiagnostics.pageErrors || []).slice(-4),
          consoleErrorsCount: rawDiagnostics.consoleErrors?.length || 0,
          consoleErrors: (rawDiagnostics.consoleErrors || []).slice(-4),
        } : null;
        const tFinish = performance.now();
        const tabCleanup = await closeSession(false);
        const tabCleanupMs = Math.round(performance.now() - tFinish);

        const elapsedMs = Math.round(performance.now() - started);
        const timings = {
          nativeConnectMs,
          gotoMs,
          ...(waitMs > 0 ? { waitMs } : {}),
          extractMs,
          ...(probe ? { probeMs } : {}),
          ...(includeInteractive ? { interactiveMs } : {}),
          ...(includeSnapshot ? { snapshotMs } : {}),
          tabCleanupMs,
        };
        const diagnosticsCounts = summarizeDiagnosticsCounts(diagnostics);
        await trace?.record('task_completed', {
          tool: 'browser_extract',
          provider: selected.name,
          url: safeTraceUrl(extracted.url),
          elapsedMs,
          timings,
          totalTextChars: extracted.totalTextChars,
          ...(probe ? { probeBytes: probeOut?.bytes ?? 0, blockedWritesCount: blockedWrites.length } : {}),
          ...(interactiveMap ? { interactiveCount: interactiveMap.elements?.length ?? 0 } : {}),
          ...(diagnosticsCounts && { diagnosticsCounts }),
          tabCleanup: tabCleanup?.status,
        }).catch(() => {});
        if (trace) {
          await appendBrowserTraceIndex(recoveryRoot, {
            traceId: trace.id,
            ...traceCtx,
            tool: 'browser_extract',
            ok: true,
            elapsedMs,
            provider: selected.name,
            url: safeTraceUrl(extracted.url),
            breakdownMs: {
              modelMs: 0,
              observeMs: Math.round(extractMs + probeMs + interactiveMs + snapshotMs),
              a11yMs: Math.round(interactiveMs + snapshotMs),
              captureMs: 0,
              actionMs: Math.round(gotoMs),
              settleMs: 0,
              waitMs: Math.round(waitMs),
              ipcMs: Math.round(nativeConnectMs + tabCleanupMs),
            },
            ...(diagnosticsCounts && { diagnosticsCounts }),
          }).catch(() => {});
        }
        const retainedId = tabCleanup?.status === 'kept_alive' ? getSessionId() : null;
        const effectiveAccessGate = pageTelemetry?.accessGate || extracted.accessGate;
        const output = {
          ...(trace && { traceId: trace.id }),
          ...(retainedId ? {
            sessionId: retainedId,
            sessionHealth: 'ready',
            sessionTtlMs: tabCleanup?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
            ...(tabCleanup?.expiresAt ? { sessionExpiresAt: new Date(tabCleanup.expiresAt).toISOString() } : {}),
          } : {}),
          ...(sessionReused ? { sessionReused: true } : {}),
          ...(sessionRecovery && { sessionRecovery }),
          ...(attachedTab ? { attachedTab } : {}),
          provider: selected.name,
          ...extracted,
          ...(effectiveAccessGate ? { accessGate: effectiveAccessGate } : {}),
          ...(pageTelemetry?.alerts?.length ? { alerts: pageTelemetry.alerts } : {}),
          ...(pageTelemetry?.dialogs?.length ? { dialogs: pageTelemetry.dialogs } : {}),
          ...(runtimeContract ? { runtimeContract } : {}),
          ...(probe ? {
            probeResult: probeOut?.value,
            ...(probeOut?.truncated ? { probeTruncated: true } : {}),
            ...(shieldEnabled && !sessionReused ? { readOnlyNetworkShield: true } : {}),
          } : {}),
          ...(blockedWrites.length > 0 ? { blockedWrites } : {}),
          ...(interactiveMap ? {
            interactiveElements: interactiveMap.elements,
            ...(interactiveMap.frames?.length ? { frames: interactiveMap.frames } : {}),
            interactiveSummary: {
              returned: interactiveMap.elements.length,
              totalVisibleCandidates: interactiveMap.totalVisibleCandidates,
              truncated: interactiveMap.truncated,
              ...(interactiveMap.shadowElementsCount ? { shadowElementsCount: interactiveMap.shadowElementsCount } : {}),
              ...(interactiveMap.iframeElementsCount ? { iframeElementsCount: interactiveMap.iframeElementsCount } : {}),
            },
          } : {}),
          ...(snapshot !== undefined && { snapshot }),
          ...(diagnostics && { diagnostics }),
          tabCleanup,
          elapsedMs,
          timings,
        };
        return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
      },
    });
  });

  server.registerTool('browser_batch', {
    description: [
      'Execute up to 20 deterministic zero-LLM steps (click, fill including contenteditable, select, check, press combos, hover, scroll, read, extract, wait, goto, drag, upload, dialog, tab, eval_action) in one paired Chrome tab.',
      'Supports >>> Shadow DOM pierce selectors, same-origin iframe targeting via step.frame, dual CSS+semantic locators, reusable sessionId (default 180s idle TTL, customizable up to 2h), failureContext self-heal, and smart CDP dryRun side-effect shield (allows read-only GraphQL queries while intercepting real mutations).',
    ].join(' '),
    inputSchema: {
      startUrl: startUrl.optional().describe('Page URL (optional when reusing an active sessionId or attaching an existing user tab via attachTab).'),
      ...(attachTabSchema ? { attachTab: attachTabSchema.optional().describe('Opt-in: attach to an already-open user tab in-place without opening a new tab, changing its tab group/position, or closing it on finish. Accepts tabId, "active", or { tabId?, active?, url?, urlContains?, titleContains?, windowId? }.') } : {}),
      sessionId: z.string().trim().min(4).max(64).optional().describe('Reuse an active ephemeral tab session from browser_task/browser_extract/browser_batch (zero reopen/navigation).'),
      keepSession: z.boolean().optional().describe('Keep the tab alive after this batch finishes or fails (default 180s idle auto-reclaim; defaults to true when sessionTtlMs is provided, otherwise false).'),
      sessionTtlMs: z.number().int().min(MIN_IDLE_TTL_MS).max(MAX_IDLE_TTL_MS).optional().describe('Custom idle auto-reclaim TTL in ms (default 180000 = 180s; range 5000..7200000 = 5s..2h). Setting sessionTtlMs enables keepSession unless keepSession=false.'),
      provider: z.string().optional().describe('Configured paired Chrome profile.'),
      lanePreset: z.string().trim().min(1).max(120).optional().describe('Optional Header Profile name (from extension panel or local.json).'),
      laneHeaders: z.record(z.string().max(128), z.string().max(1024)).optional().describe('Optional task-scoped HTTP routing headers (isolated from extension manual headers).'),
      laneUrlPrefixes: z.array(z.string()).min(1).max(16).optional().describe('Optional absolute HTTP(S) URL prefixes for scoped lane headers.'),
      steps: browserBatchSteps,
      allowCrossOrigin: z.boolean().optional().describe('Deprecated. HTTP(S) navigation across sites is always available.'),
      operationId: z.string().max(120).optional().describe('Optional stable operation ID for side-effect ledger and policy approval binding.'),
      approvalId: z.string().max(120).optional().describe('Optional HITL approval ticket ID when a safety policy or dryRun intercepts a high-risk batch.'),
      dryRun: z.boolean().optional().describe('Intercept real outgoing write mutations (REST write, GraphQL mutation, file upload, sendBeacon) via smart CDP Fetch shield and return a redacted diff + semantic sideEffectHash + approval ticket.'),
      allowReadOnlyQueries: z.boolean().optional().describe('When dryRun=true, automatically pass read-only GraphQL queries & readOnlyUrlPatterns without triggering false approvals (default true).'),
      readOnlyUrlPatterns: z.array(z.string().trim().min(1).max(300)).max(16).optional().describe('Optional wildcard URL patterns treated as read-only POST queries during dryRun.'),
      clearOriginStorage: z.boolean().optional().describe('Clear all browser storage (localStorage, sessionStorage, IndexedDB, cookies, cache) for startUrl origin via CDP Storage.clearDataForOrigin before navigating (default false).'),
      viewport: viewportSchema.optional().describe('Optional emulated viewport size & mobile flag (e.g. {width:1280,height:720}).'),
      colorScheme: colorSchemeSchema.optional().describe('Optional emulated prefers-color-scheme ("light" or "dark").'),
      foreground: z.boolean().optional().describe('Explicitly activate the task tab in the foreground (default false).'),
      keepOpen: z.boolean().optional().describe('Keep the task tab open after batch finishes (default false).'),
      ...(recordVideoSchema ? { recordVideo: recordVideoSchema.optional().describe('Record an in-viewport demo video of this deterministic batch run (zero LLM pause).') } : {}),
      ...(humanizeSchema ? { humanize: humanizeSchema.optional().describe('Optional human-like interaction mode for smooth demo recordings (curved mouse movement, click ripple, natural typing, eased scrolling). Defaults to false.') } : {}),
      timeoutMs: browserBatchTimeout,
    },
  }, async ({ startUrl: targetUrl, attachTab, sessionId, keepSession, sessionTtlMs, provider, lanePreset, laneHeaders, laneUrlPrefixes, steps, operationId, approvalId, dryRun = false, allowReadOnlyQueries = true, readOnlyUrlPatterns, clearOriginStorage = false, viewport, colorScheme, foreground = false, keepOpen = false, recordVideo, humanize, timeoutMs }, extra) => {
    const tool = 'browser_batch';
    if (process.env.AAP_STRICT_POINT_POLICY === '1' && steps.some(s => s.op === 'tap' || s.op === 'swipe')) {
      const message = 'Strict point policy requires a guarded snapshot action. Use browser_task without direct steps.';
      return { isError: true, content: [{type:'text',text:message}],
        structuredContent: {ok:false, code:'POINT_POLICY_DENIED', message, completedSteps:0, effect:'not_dispatched'} };
    }
    const effectiveKeepSession = keepSession !== undefined ? Boolean(keepSession) : sessionTtlMs !== undefined;
    let normalizedAttachTab = null;
    try {
      normalizedAttachTab = normalizeAttachTab(attachTab);
    } catch (err) {
      const msg = String(err?.message || err);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: err?.code || 'INVALID_ATTACH_TAB', message: msg },
      };
    }
    let resolvedHumanize = null;
    try {
      resolvedHumanize = normalizeHumanize(humanize);
    } catch (err) {
      const msg = String(err?.message || err);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'INVALID_BATCH', message: msg },
      };
    }
    let resolvedRecordVideo = null;
    try {
      resolvedRecordVideo = normalizeRecordVideo(recordVideo, path.join(path.dirname(configFile), 'recordings'));
    } catch (err) {
      const msg = String(err?.message || err);
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'INVALID_BATCH', message: msg },
      };
    }
    if (resolvedHumanize && resolvedRecordVideo && (recordVideo === true || (typeof recordVideo === 'object' && recordVideo?.speed === undefined))) {
      resolvedRecordVideo = { ...resolvedRecordVideo, speed: 1 };
    }
    const effectiveBatchTimeoutMs = timeoutMs ?? ((resolvedHumanize || resolvedRecordVideo) ? 60_000 : 15_000);
    const effectiveBatchViewport = applyRecordingViewportDpr(viewport || resolvedRecordVideo?.targetViewport, resolvedRecordVideo);
    if (!targetUrl && !sessionId && !normalizedAttachTab) {
      return {
        isError: true,
        content: [{ type: 'text', text: 'browser_batch requires startUrl, an active sessionId, or attachTab.' }],
        structuredContent: { ok: false, code: 'INVALID_BATCH', message: 'browser_batch requires startUrl, an active sessionId, or attachTab.' },
      };
    }
    if (sessionId && normalizedAttachTab) {
      const msg = 'INVALID_EXECUTION_SCOPE: sessionId and attachTab are mutually exclusive.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'INVALID_EXECUTION_SCOPE', message: msg },
      };
    }
    if (normalizedAttachTab && clearOriginStorage) {
      const msg = 'INVALID_EXECUTION_SCOPE: clearOriginStorage cannot be used with attachTab on an existing user tab.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'INVALID_EXECUTION_SCOPE', message: msg },
      };
    }
    if (sessionId && (dryRun || clearOriginStorage || lanePreset || laneHeaders || laneUrlPrefixes)) {
      const conflicts = [];
      if (dryRun) conflicts.push('dryRun');
      if (clearOriginStorage) conflicts.push('clearOriginStorage');
      if (lanePreset || laneHeaders || laneUrlPrefixes) conflicts.push('laneHeaders');
      const msg = `SESSION_REUSE_OPTION_CONFLICT: Cannot use ${conflicts.join(', ')} with an existing sessionId. Omit sessionId and pass startUrl to open a fresh isolated/shielded tab.`;
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'SESSION_REUSE_OPTION_CONFLICT', message: msg },
      };
    }
    const hasMutatingSteps = isMutatingBrowserBatchSteps(steps);
    const targetForHash = targetUrl || (sessionId ? `session:${sessionId}` : `attachTab:${JSON.stringify(normalizedAttachTab)}`);
    const actionHash = computeActionFingerprint({ domain: 'browser', target: targetForHash, steps });

    let authorizedGrantScope = null;
    if (hasMutatingSteps && !dryRun) {
      const gate = evaluatePolicyGate({
        domain: 'browser',
        text: JSON.stringify(steps),
        target: targetForHash,
        steps,
        operationId,
        approvalId,
        actionSummary: `高危浏览器批量操作: browser_batch (${sanitizeReplayUrl(targetUrl) || targetForHash})`,
        env: process.env,
      });
      if (!gate.allowed) {
        if (gate.approvalRequired) {
          const payload = {
            status: 'approval_required',
            operationId: gate.operationId,
            approvalId: gate.approvalId,
            actionHash: gate.actionHash,
            ...(gate.grantScope ? { grantScope: gate.grantScope, grantScopeSummary: gate.grantScopeSummary } : {}),
            riskLevel: gate.riskLevel,
            requiresHumanChannel: gate.requiresHumanChannel,
            matchedRule: gate.matchedRule,
            message: gate.message,
          };
          return { structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
        }
        const payload = { ok: false, error: { code: gate.code, message: gate.message }, operationId: gate.operationId, approvalId };
        return { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
      }
      authorizedGrantScope = gate.grantScope ?? null;

      if (operationId) {
        const opKernel = openStateKernel({ env: process.env });
        try {
          const reserved = opKernel.reserveOperation({ operationId, domain: 'browser', target: targetForHash, bindingHash: actionHash });
          if (!reserved.ok) {
            const payload = {
              ok: false,
              error: { code: reserved.code, message: `Operation ${operationId} blocked (${reserved.code}).` },
              operation: reserved.operation,
            };
            return { isError: true, structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] };
          }
          opKernel.transitionOperation(operationId, { state: 'dispatching', effect: 'unknown' });
        } finally {
          opKernel.close();
        }
      }
    }

    const startRoute = targetUrl
      ? (() => {
          try {
            const parsed = new URL(targetUrl);
            return `${parsed.origin}${parsed.pathname}`;
          } catch {
            return 'default';
          }
        })()
      : 'session';
    const hasWriteGate = Boolean(!dryRun && authorizedGrantScope?.allowedWrites?.length > 0);
    if (sessionId && hasWriteGate) {
      const msg = 'SESSION_REUSE_OPTION_CONFLICT: Cannot attach an Authorized Write-Gate onto a reused sessionId. Omit sessionId and pass startUrl to open a clean shielded tab.';
      return {
        isError: true,
        content: [{ type: 'text', text: msg }],
        structuredContent: { ok: false, code: 'SESSION_REUSE_OPTION_CONFLICT', message: msg },
      };
    }
    const effectiveShieldRoutes = dryRun
      ? buildDryRunMockRoutes({ allowReadOnlyQueries, readOnlyUrlPatterns })
      : hasWriteGate
        ? buildAuthorizedWriteGateRoutes({ grantScope: authorizedGrantScope, allowReadOnlyQueries, readOnlyUrlPatterns })
        : undefined;
    const response = await withDirectPairedSession({
      toolName: tool,
      errorCode: 'BROWSER_BATCH_FAILED',
      startUrl: targetUrl,
      attachTab: normalizedAttachTab,
      sessionId,
      keepSession: (dryRun || hasWriteGate) ? false : effectiveKeepSession,
      sessionTtlMs,
      provider,
      ...(lanePreset ? { lanePreset } : {}),
      ...(laneHeaders ? { laneHeaders } : {}),
      ...(laneUrlPrefixes ? { laneUrlPrefixes } : {}),
      clearOriginStorage,
      ...(effectiveBatchViewport ? { viewport: effectiveBatchViewport } : {}),
      ...(colorScheme ? { colorScheme } : {}),
      ...(foreground ? { foreground: true } : {}),
      ...(effectiveShieldRoutes ? { mockRoutes: effectiveShieldRoutes } : {}),
      shieldMode: dryRun ? 'dryrun' : (hasWriteGate ? 'authorized_write_gate' : null),
      readOnly: !operationId && !approvalId && !dryRun && !keepOpen && !recordVideo
        && steps.every(step => ['read', 'extract', 'wait'].includes(step.op)),
      requiresUnshieldedWrites: hasMutatingSteps && !dryRun && !hasWriteGate,
      ...(hasMutatingSteps && !dryRun ? { writeLeaseOrigin: startRoute } : {}),
      timeoutMs: effectiveBatchTimeoutMs,
      extraSignal: extra.signal,
      extraMeta: extra?._meta,
      traceStartFields: {
        ops: steps.map(step => step.op),
        ...(targetUrl ? { replayUrl: sanitizeReplayUrl(targetUrl) } : {}),
        ...(dryRun ? { dryRun: true } : {}),
        ...(hasWriteGate ? { authorizedWriteGate: true } : {}),
        ...(resolvedHumanize ? { humanizePreset: resolvedHumanize.preset } : {}),
        ...(resolvedRecordVideo ? { recordVideo: true } : {}),
      },
      execute: async ({ session, selected, effectiveUrl, attachedTab, sessionReused, sessionRecovery, getSessionId, markBatchDispatched, trace, traceCtx, started, leaseWaitedMs, nativeConnectMs, gotoMs, closeSession, signal }) => {
        const runStartUrl = effectiveUrl || session.page.url();
        assertAllowedPage(runStartUrl);
        const cleanStart = sanitizeReplayUrl(runStartUrl);
        if (cleanStart) {
          await trace?.record('page_navigated', { url: cleanStart }).catch(() => {});
        }
        const issueBatchDryRunApproval = async ({ sideEffectSummary, resultPayload, diagnostics, pageTelemetry, runtimeContract, batchMs, batchError = null }) => {
          const interceptedRequests = sideEffectSummary.httpWrites;
          const tFinish = performance.now();
          const tabCleanup = await closeSession(false, { forceClose: true });
          const tabCleanupMs = Math.round(performance.now() - tFinish);
          const elapsedMs = Math.round(performance.now() - started);
          const timings = {
            ...(leaseWaitedMs > 0 ? { leaseWaitedMs } : {}),
            nativeConnectMs,
            gotoMs,
            batchMs,
            tabCleanupMs,
          };
          const urlForEntry = resultPayload?.url || session.page.url() || runStartUrl;
          const entry = {
            tool, provider: selected.name, url: safeTraceUrl(urlForEntry), elapsedMs,
          };
          const opId = operationId || `op_${Date.now()}`;
          const dryRunGrantScope = buildGrantScopeFromSideEffects(sideEffectSummary);
          const kernel = openStateKernel({ env: process.env });
          let ticket;
          let requiresHumanChannel = false;
          try {
            requiresHumanChannel = kernel.getApprovalPolicyMode(process.env) === 'strict';
            const summaryParts = [];
            if (interceptedRequests.length > 0) {
              summaryParts.push(`${interceptedRequests.length} 个 HTTP 写请求 (${interceptedRequests.map(r => `${r.method} ${r.pathname || r.url}${r.operationName ? `#${r.operationName}` : ''}`).join(', ')})`);
            }
            if (sideEffectSummary.wsMutations.length > 0) {
              summaryParts.push(`${sideEffectSummary.wsMutations.length} 个 WebSocket 出站写帧`);
            }
            ticket = kernel.issueApproval({
              operationId: opId,
              kind: 'dry_run_guard',
              actionSummary: `Web Dry-Run 拦截 ${summaryParts.join(' + ')}`,
              actionHash,
              grantScope: dryRunGrantScope,
              riskLevel: 'high',
              requireHumanChannel: requiresHumanChannel,
            });
          } finally {
            kernel.close();
          }
          await trace?.record('policy_gate', {
            blocked: true,
            decision: 'require_approval',
            code: 'APPROVAL_REQUIRED',
            operationId: opId,
            approvalId: ticket.approvalId,
            interceptedCount: interceptedRequests.length,
            wsMutationsCount: sideEffectSummary.wsMutations.length,
            ...(batchError ? { postInterceptBatchError: batchError } : {}),
          }).catch(() => {});
          await trace?.record('task_completed', { ...entry, status: 'blocked', dryRun: true, interceptedCount: interceptedRequests.length, wsMutationsCount: sideEffectSummary.wsMutations.length, sideEffectHash: sideEffectSummary.sideEffectHash, timings, tabCleanup: tabCleanup?.status, ...(batchError ? { postInterceptBatchError: batchError } : {}) }).catch(() => {});
          if (trace) await appendBrowserTraceIndex(recoveryRoot, {
            ...entry,
            ...traceCtx,
            traceId: trace.id,
            ok: false,
            status: 'blocked',
            stopReason: 'approval_required',
            errorCode: 'APPROVAL_REQUIRED',
            errorSummary: batchError
              ? `Web Dry-Run intercepted ${interceptedRequests.length} mutation(s); post-intercept step error: ${batchError}`.slice(0, 180)
              : `Web Dry-Run intercepted ${interceptedRequests.length} mutation(s) awaiting human approval.`,
            operationId: opId,
          }).catch(() => {});
          const payload = {
            status: 'approval_required',
            dryRun: true,
            ...(trace && { traceId: trace.id }),
            operationId: opId,
            approvalId: ticket.approvalId,
            actionHash,
            sideEffectHash: sideEffectSummary.sideEffectHash,
            ...(ticket.grantScope ? { grantScope: ticket.grantScope, grantScopeSummary: ticket.grantScopeSummary } : {}),
            requiresHumanChannel,
            interceptedRequests,
            ...(sideEffectSummary.wsMutations.length > 0 ? { wsMutations: sideEffectSummary.wsMutations } : {}),
            provider: selected.name,
            ...(pageTelemetry?.accessGate ? { accessGate: pageTelemetry.accessGate } : {}),
            ...(pageTelemetry?.alerts?.length ? { alerts: pageTelemetry.alerts } : {}),
            ...(pageTelemetry?.dialogs?.length ? { dialogs: pageTelemetry.dialogs } : {}),
            ...(runtimeContract ? { runtimeContract } : {}),
            ...(resultPayload || { url: urlForEntry }),
            ...(batchError ? { postInterceptBatchError: batchError } : {}),
            tabCleanup,
            elapsedMs,
            timings,
            message: 'Web Dry-Run intercepted real backend mutation(s) before they reached the server. Review interceptedRequests and grantScope with the user, confirm, then retry without dryRun passing operationId and approvalId (execution will enforce an Authorized Write-Gate locked strictly to grantScope).',
          };
          return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        };

        const tBatch = performance.now();
        const recordingCtrl = resolvedRecordVideo
          ? createPairedRecordingController({
              config: { configFile, recordVideo: resolvedRecordVideo },
              getActiveSession: () => session,
            })
          : null;
        const showCursor = () => recordingCtrl?.getState()?.showCursor ?? recordVideo?.showCursor ?? true;
        const humanizeCtrl = resolvedHumanize
          ? createHumanizeController(session.page, resolvedHumanize, {
              signal,
              getDeadlineAt: () => Date.now() + effectiveBatchTimeoutMs - Math.round(performance.now() - started),
              getVisualOptions: () => {
                const rec = recordingCtrl?.getState?.();
                return {
                  showCursor: showCursor(),
                  showActionHud: rec ? rec.showActionHud : (resolvedRecordVideo?.showActionHud !== false),
                };
              },
            })
          : null;
        if (recordingCtrl) {
          await recordingCtrl.start(session.page).catch(() => {});
        }
        let savedRecording = null;
        let result;
        const control = await attachControl(session.page, { signal, trace, protectedTask: Boolean(operationId || hasWriteGate || dryRun) });
        try {
          result = await runBrowserBatch(session.page, steps, runStartUrl, signal, {
            session,
            humanize: humanizeCtrl,
            recording: recordingCtrl,
            showCursor: showCursor(),
            onStep: async ({ stepIndex, step, ok, durationMs, targeting, text: readText, itemsCount, url: stepUrl, matchedBy, resolvedSelector, error }) => {
              if (ok && isMutatingBrowserBatchSteps([step])) {
                markBatchDispatched();
              }
              const sanitizedSpec = {
                op: step.op,
                ...(step.frame ? { frame: step.frame } : {}),
                ...(step.selector ? { selector: step.selector } : {}),
                ...(step.target ? { target: step.target } : {}),
                ...(step.op === 'drag' && step.targetSelector ? { targetSelector: step.targetSelector } : {}),
                ...(step.op === 'drag' && step.targetTarget ? { targetTarget: step.targetTarget } : {}),
                ...(step.op === 'upload' ? { fileCount: step.files?.length ?? 0 } : {}),
                ...(step.op === 'dialog' ? { action: step.action } : {}),
                ...(step.op === 'tab' ? { action: step.action, ...(step.tabId ? { tabId: step.tabId } : {}), ...(step.url ? { url: sanitizeReplayUrl(step.url) } : {}) } : {}),
                ...(step.op === 'eval_action' ? { code: step.code } : {}),
                ...(step.op === 'goto' && step.url ? { url: sanitizeReplayUrl(step.url) } : {}),
                ...(step.op === 'check' ? { checked: step.checked } : {}),
                ...(step.op === 'press' ? { key: step.key } : {}),
                ...(step.op === 'extract' && step.attr ? { attr: step.attr } : {}),
                ...(step.op === 'extract' && step.optional ? { optional: true } : {}),
                ...(step.op === 'wait' && step.text ? { text: step.text } : {}),
                ...(step.op === 'wait' && typeof step.ms === 'number' ? { ms: step.ms } : {}),
                ...(step.op === 'scroll' && typeof step.deltaY === 'number' ? { deltaY: step.deltaY } : {}),
                ...(step.op === 'scroll' && typeof step.deltaX === 'number' ? { deltaX: step.deltaX } : {}),
                ...(step.waitForNavigation ? { waitForNavigation: true } : {}),
                ...(step.op === 'read' && step.text !== undefined ? { text: step.text } : {}),
                ...(step.op === 'read' && step.contains !== undefined ? { contains: step.contains } : {}),
              };
              await trace?.record('batch_step', {
                step: stepIndex,
                op: step.op,
                ok,
                ...(typeof durationMs === 'number' ? { durationMs } : {}),
                ...(targeting ? { targeting } : {}),
                stepSpec: sanitizedSpec,
                ...(step.op === 'fill' || step.op === 'select' ? { hasValue: true } : {}),
                ...(typeof readText === 'string' ? { readText: readText.slice(0, 120) } : {}),
                ...(typeof itemsCount === 'number' ? { itemsCount } : {}),
                ...(stepUrl ? { url: sanitizeReplayUrl(stepUrl) } : {}),
                ...(matchedBy ? { matchedBy } : {}),
                ...(resolvedSelector ? { resolvedSelector } : {}),
                ...(error ? { error: String(error).slice(0, 200) } : {}),
              }).catch(() => {});
            },
          });
        } catch (batchErr) {
          if (batchErr?.batch?.effect && batchErr.batch.effect !== 'not_dispatched') {
            markBatchDispatched();
          }
          // dryRun 拦截写请求返回 428 后，后续 wait/read 断言常会因此抛错；优先核查副作用并签发 approval_required 票据
          if (dryRun) {
            const diagAfterErr = await session.getDiagnostics?.().catch(() => null);
            const summaryAfterErr = extractSideEffectSummary(diagAfterErr);
            if (summaryAfterErr?.hasMutations) {
              if (recordingCtrl) await recordingCtrl.finalize().catch(() => {});
              const batchMs = Math.round(performance.now() - tBatch);
              return await issueBatchDryRunApproval({
                sideEffectSummary: summaryAfterErr,
                resultPayload: batchErr.batch ? { batch: batchErr.batch, url: session.page.url() || runStartUrl } : null,
                diagnostics: diagAfterErr,
                pageTelemetry: null,
                runtimeContract: null,
                batchMs,
                batchError: String(batchErr.message || batchErr).slice(0, 300),
              });
            }
          }
          if (hasWriteGate) {
            const diagAfterErr = await session.getDiagnostics?.().catch(() => null);
            const violations = extractScopeViolations(diagAfterErr);
            if (violations.length > 0) {
              await trace?.record('scope_violation_blocked', { count: violations.length, violations: violations.slice(0, 5) }).catch(() => {});
              if (recordingCtrl) await recordingCtrl.finalize().catch(() => {});
              throw Object.assign(
                new Error(`SCOPE_VIOLATION_BLOCKED: Blocked ${violations.length} mutation(s) outside authorized point scope (${violations.map(v => `${v.method} ${v.url} [${v.reason}]`).join('; ')}).`),
                { code: 'SCOPE_VIOLATION_BLOCKED', batch: { ...batchErr?.batch, scopeViolations: violations, effect: 'not_dispatched' } },
              );
            }
          }
          if (recordingCtrl) {
            await recordingCtrl.finalize().catch(() => {});
          }
          throw batchErr;
        } finally {
          await control.close();
        }
        if (recordingCtrl) {
          savedRecording = await recordingCtrl.finalize().catch(() => null);
        }
        if (hasMutatingSteps) markBatchDispatched();
        assertAllowedPage(result.url);
        const cleanEnd = sanitizeReplayUrl(result.url);
        if (cleanEnd && cleanEnd !== cleanStart) {
          await trace?.record('page_navigated', { url: cleanEnd }).catch(() => {});
        }
        const diagnostics = await session.getDiagnostics?.().catch(() => null);
        const scopeViolations = extractScopeViolations(diagnostics);
        if (scopeViolations.length > 0) {
          await trace?.record('scope_violation_blocked', { count: scopeViolations.length, violations: scopeViolations.slice(0, 5) }).catch(() => {});
        }
        const pageTelemetry = await session.page.evaluate(capturePageStateTelemetryInPage).catch(() => null);
        const batchMs = Math.round(performance.now() - tBatch);
        const runtimeContract = diagnostics && (
          (diagnostics.failedRequests?.length || 0) > 0
          || (diagnostics.pageErrors?.length || 0) > 0
          || (diagnostics.consoleErrors?.length || 0) > 0
        ) ? {
          failedRequestsCount: diagnostics.failedRequests?.length || 0,
          failedRequests: (diagnostics.failedRequests || []).slice(-6),
          pageErrorsCount: diagnostics.pageErrors?.length || 0,
          pageErrors: (diagnostics.pageErrors || []).slice(-4),
          consoleErrorsCount: diagnostics.consoleErrors?.length || 0,
          consoleErrors: (diagnostics.consoleErrors || []).slice(-4),
        } : null;
        const sideEffectSummary = dryRun ? extractSideEffectSummary(diagnostics) : null;
        if (dryRun && sideEffectSummary?.hasMutations) {
          return await issueBatchDryRunApproval({
            sideEffectSummary,
            resultPayload: result,
            diagnostics,
            pageTelemetry,
            runtimeContract,
            batchMs,
          });
        }
        const tFinish = performance.now();
        const tabCleanup = await closeSession(keepOpen);
        const tabCleanupMs = Math.round(performance.now() - tFinish);
        const elapsedMs = Math.round(performance.now() - started);
        const timings = {
          ...(leaseWaitedMs > 0 ? { leaseWaitedMs } : {}),
          nativeConnectMs,
          gotoMs,
          batchMs,
          tabCleanupMs,
        };
        const entry = {
          tool, provider: selected.name, url: safeTraceUrl(result.url), elapsedMs,
        };
        await trace?.record('task_completed', { ...entry, timings, tabCleanup: tabCleanup?.status }).catch(() => {});
        const batchSum = trace?.summarize?.(elapsedMs);
        if (trace) await appendBrowserTraceIndex(recoveryRoot, {
          ...entry,
          ...traceCtx,
          traceId: trace.id,
          ok: true,
          steps: result.steps?.length ?? steps.length,
          ...(batchSum ? {
            breakdownMs: {
              ...batchSum.breakdownMs,
              ipcMs: Math.round((batchSum.breakdownMs?.ipcMs || 0) + nativeConnectMs + tabCleanupMs + leaseWaitedMs),
            },
            targeting: batchSum.counts?.targeting,
            anomalyTags: batchSum.anomalyTags,
          } : {}),
        }).catch(() => {});
        const retainedId = tabCleanup?.status === 'kept_alive' ? getSessionId() : null;
        const output = {
          ...(trace && { traceId: trace.id }),
          ...(retainedId ? {
            sessionId: retainedId,
            sessionHealth: 'ready',
            sessionTtlMs: tabCleanup?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
            ...(tabCleanup?.expiresAt ? { sessionExpiresAt: new Date(tabCleanup.expiresAt).toISOString() } : {}),
          } : {}),
          ...(sessionReused ? { sessionReused: true } : {}),
          ...(sessionRecovery && { sessionRecovery }),
          ...(attachedTab ? { attachedTab } : {}),
          ...(operationId && hasMutatingSteps && !dryRun ? { operationId, effect: 'applied' } : {}),
          ...(dryRun ? { dryRun: true, interceptedRequests: [] } : {}),
          ...(hasWriteGate ? { authorizedWriteGate: { enforced: true, grantScopeSummary: buildGrantScopeSummary(authorizedGrantScope) } } : {}),
          ...(scopeViolations.length > 0 ? { scopeViolations } : {}),
          provider: selected.name,
          ...(pageTelemetry?.accessGate ? { accessGate: pageTelemetry.accessGate } : {}),
          ...(pageTelemetry?.alerts?.length ? { alerts: pageTelemetry.alerts } : {}),
          ...(pageTelemetry?.dialogs?.length ? { dialogs: pageTelemetry.dialogs } : {}),
          ...(runtimeContract ? { runtimeContract } : {}),
          ...(savedRecording ? { recording: savedRecording } : {}),
          ...(resolvedHumanize ? { humanize: { preset: resolvedHumanize.preset, speed: resolvedHumanize.speed } } : {}),
          ...result,
          tabCleanup,
          elapsedMs,
          timings,
        };
        return { content: [{ type: 'text', text: JSON.stringify(output) }], structuredContent: output };
      },
    });

    if (hasMutatingSteps && !dryRun && operationId) {
      const sc = response?.structuredContent;
      const nextEffect = sc?.effect ?? (response?.isError ? 'unknown' : 'applied');
      const nextState = nextEffect === 'applied' ? 'applied' : (nextEffect === 'not_dispatched' ? 'not_dispatched' : 'unknown');
      const opKernel = openStateKernel({ env: process.env });
      try {
        opKernel.transitionOperation(operationId, {
          state: nextState,
          effect: nextEffect,
          ...(typeof sc?.traceId === 'string' ? { traceId: sc.traceId } : {}),
        });
      } finally {
        opKernel.close();
      }
    }
    return response;
  });

  server.registerTool('browser_inspect', {
    description: [
      'Fast direct UI visual inspection, bug annotation overlay, and lossless PNG screenshot (~0.7s, no internal LLM).',
      'USE FOR: UI acceptance, visual checks, or drawing numbered bug/warning/ok/info highlights (by CSS selector or viewport box) and returning a lossless PNG screenshot.',
      'DO NOT USE FOR: multi-step clicks/form interactions (use browser_task) or text-only data extraction without screenshots (use browser_extract).',
      'BOUNDARIES: read-only on page state (temporary overlay is auto-removed after PNG capture); opens one tab in the AAP group and auto-closes it unless keepOpen: true.',
    ].join(' '),
    inputSchema: {
      startUrl: startUrl.optional().describe('HTTP or HTTPS page to inspect (optional when reusing an active sessionId or attaching an existing user tab via attachTab).'),
      ...(attachTabSchema ? { attachTab: attachTabSchema.optional().describe('Opt-in: attach to an already-open user tab in-place without opening a new tab, changing its tab group/position, or closing it on finish. Accepts tabId, "active", or { tabId?, active?, url?, urlContains?, titleContains?, windowId? }.') } : {}),
      sessionId: z.string().trim().min(4).max(64).optional().describe('Reuse an active ephemeral tab session returned by a previous keepSession=true or sessionTtlMs call (zero reopen/navigation overhead).'),
      keepSession: z.boolean().optional().describe('Keep the tab alive in memory for subsequent reuse (default 180s idle auto-reclaim; defaults to true when sessionTtlMs is provided, otherwise false).'),
      sessionTtlMs: z.number().int().min(MIN_IDLE_TTL_MS).max(MAX_IDLE_TTL_MS).optional().describe('Custom idle auto-reclaim TTL in ms (default 180000 = 180s; range 5000..7200000 = 5s..2h). Setting sessionTtlMs enables keepSession unless keepSession=false.'),
      provider: z.string().max(100).optional().describe('Name of the registered Chrome profile provider (defaults to the default provider).'),
      foreground: z.boolean().optional().describe('Explicitly activate the task tab in the foreground (default false).'),
      dialogPolicy: z.enum(['accept', 'dismiss']).optional().describe('Default action for native dialogs (default "accept").'),
      viewport: viewportSchema.optional().describe('Optional emulated viewport size & mobile flag (e.g. {width:390,height:844,mobile:true}).'),
      colorScheme: colorSchemeSchema.optional().describe('Optional emulated prefers-color-scheme ("light" or "dark").'),
      lanePreset: z.string().trim().min(1).max(120).optional().describe('Optional lane preset name in local.json.'),
      laneHeaders: z.record(z.string().max(128), z.string().max(1024)).optional().describe('Optional task-scoped HTTP routing headers.'),
      laneUrlPrefixes: z.array(z.string()).min(1).max(16).optional().describe('Absolute HTTP(S) URL prefixes for scoped lane headers.'),
      mockRoutes: z.array(mockRouteSchema).min(1).max(20).optional().describe('Optional task-scoped API mocks & response rewriters via CDP Fetch + host VM sandbox (supports URL + headers + body composite matching, stage: "request"|"response"|"both", and JS handler code).'),
      keepOpen: z.boolean().optional().describe('Keep the task tab open after capture. Defaults to false.'),
      captureScreenshot: z.boolean().optional().describe('Save a lossless PNG screenshot. Defaults to true.'),
      fullPage: z.boolean().optional().describe('Capture full scrollable page beyond the viewport. Defaults to false.'),
      clipSelector: z.string().trim().min(1).max(300).optional().describe('Optional CSS selector to capture a cropped screenshot of a single element.'),
      clip: clipRectSchema.optional().describe('Optional custom viewport pixel region {x, y, width, height} to capture a region screenshot.'),
      annotations: z.array(directAnnotationSchema).max(20).optional().describe('Optional numbered UI bug highlights drawn before capturing the PNG.'),
      spotlight: z.boolean().optional().describe('Dim non-annotated regions with a spotlight veil when annotations are present (default false).'),
      includeAudit: z.boolean().optional().describe('Run a read-only full-page frontend QA & design-token audit across the top document, Open Shadow DOM, and same-origin iframes (overflow, overlaps/hit-test occlusions, broken images, WCAG contrast, spacing/alignment tokens) and return audit data (default false).'),
      auditMatrix: z.array(z.strictObject({
        label: z.string().trim().min(1).max(60).optional(),
        viewport: viewportSchema.optional(),
        colorScheme: colorSchemeSchema.optional(),
      })).max(6).optional().describe('Optional multi-environment matrix [{ label?, viewport?, colorScheme? }] audited in one shot when includeAudit=true (auto-restores original env).'),
      grid: z.boolean().optional().describe('Overlay a temporary pixel coordinate ruler grid before capturing the PNG to assist Canvas/SVG pointer actions (default false).'),
      gridStep: z.number().int().min(40).max(400).optional().describe('Grid spacing in CSS pixels when grid=true (default 100).'),
      screenshotDir: z.string().max(512).optional().describe('Optional absolute directory to save the PNG.'),
      returnImages: z.boolean().optional().describe('Include the PNG as an MCP image content block. Defaults to true.'),
      waitFor: directWaitForSchema.optional().describe('Optional SPA readiness wait before snapshot/annotation/screenshot (selector, visible text, CSS animation settled, or ms pause).'),
    },
  }, async ({
    startUrl: targetUrl,
    attachTab,
    sessionId,
    keepSession,
    sessionTtlMs,
    provider,
    foreground = false,
    dialogPolicy,
    viewport,
    colorScheme,
    lanePreset,
    laneHeaders,
    laneUrlPrefixes,
    mockRoutes,
    keepOpen = false,
    captureScreenshot = true,
    fullPage = false,
    clipSelector,
    clip,
    annotations = [],
    spotlight = false,
    includeAudit = false,
    auditMatrix,
    grid = false,
    gridStep = 100,
    screenshotDir,
    returnImages = true,
    waitFor,
  }, extra) => {
    const effectiveKeepSession = keepSession !== undefined ? Boolean(keepSession) : sessionTtlMs !== undefined;
    return await withDirectPairedSession({
      toolName: 'browser_inspect',
      errorCode: 'BROWSER_INSPECT_FAILED',
      readOnly: true,
      startUrl: targetUrl,
      attachTab,
      sessionId,
      keepSession: effectiveKeepSession,
      sessionTtlMs,
      provider,
      lanePreset,
      laneHeaders,
      laneUrlPrefixes,
      mockRoutes,
      viewport,
      colorScheme,
      foreground,
      dialogPolicy,
      waitFor,
      timeoutMs: waitFor?.timeoutMs ? Math.min(50_000, 30_000 + waitFor.timeoutMs) : 30_000,
      extraSignal: extra.signal,
      extraMeta: extra?._meta,
      traceStartFields: {
        annotationCount: annotations.length,
        captureScreenshot,
        fullPage,
        clipped: Boolean(clipSelector || clip),
        hasWaitFor: Boolean(waitFor),
        hasLaneHeaders: Boolean(lanePreset || laneHeaders),
        hasMockRoutes: Boolean(mockRoutes?.length),
        ...(viewport && { viewport }),
        ...(colorScheme && { colorScheme }),
      },
      execute: async ({ session, selected, attachedTab, sessionReused, sessionRecovery, getSessionId, trace, traceCtx, started, nativeConnectMs, gotoMs, waitMs, closeSession, signal }) => {
        const resolvedScreenshotDir = screenshotDir?.trim()
          ? (path.isAbsolute(screenshotDir.trim()) ? screenshotDir.trim() : (() => { throw new Error('screenshotDir must be an absolute path.'); })())
          : path.join(path.dirname(configFile), 'screenshots');

        const isSameOrigin = (left, right) => {
          try {
            return new URL(left).origin === new URL(right).origin;
          } catch {
            return false;
          }
        };

        let finalUrl = '';
        let snap = null;
        let snapshotMs = 0;
        let placed = [];
        let missingAnnotations = [];
        let overlayMs = 0;
        let captureMs = 0;
        let writeMs = 0;
        let cleanupMs = 0;
        let screenshotPath = null;
        let pngBytes = null;
        let auditReport = null;
        let auditError = null;

        for (let inspectAttempt = 0; inspectAttempt < 2; inspectAttempt += 1) {
          finalUrl = session.page.url();
          assertAllowedPage(finalUrl);
          placed = [];
          missingAnnotations = [];
          overlayMs = 0;
          captureMs = 0;
          writeMs = 0;
          cleanupMs = 0;
          screenshotPath = null;
          pngBytes = null;
          auditError = null;

          const tSnap = performance.now();
          snap = await session.page.snapshot({ includeIframes: false });
          if (session.page.url() !== finalUrl) {
            const nextUrl = session.page.url();
            if (inspectAttempt === 0 && isSameOrigin(finalUrl, nextUrl)) {
              assertAllowedPage(nextUrl);
              await delay(250, undefined, { signal });
              continue;
            }
            throw new Error('The page navigated during inspection. Retry against the intended page.');
          }
          snapshotMs = Math.round(performance.now() - tSnap);

          if (includeAudit) {
            try {
              auditReport = await runMultiEnvFrontendAudit(session.page, {
                includeDesignTokens: true,
                includeShadow: true,
                includeIframes: true,
                ...(Array.isArray(auditMatrix) && auditMatrix.length > 0 ? { matrix: auditMatrix } : {}),
                restoreViewport: currentViewport(session.page) ?? null,
                restoreColorScheme: colorScheme ?? null,
              });
              if (auditReport?.error) {
                auditError = String(auditReport.error);
              } else if (auditReport && session.getDiagnostics) {
                const liveDiag = await session.getDiagnostics().catch(() => null);
                if (liveDiag) {
                  auditReport.runtimeContract = {
                    failedRequestsCount: Array.isArray(liveDiag.failedRequests) ? liveDiag.failedRequests.length : 0,
                    failedRequests: Array.isArray(liveDiag.failedRequests) ? liveDiag.failedRequests.slice(-8) : [],
                    pageErrorsCount: Array.isArray(liveDiag.pageErrors) ? liveDiag.pageErrors.length : 0,
                    pageErrors: Array.isArray(liveDiag.pageErrors) ? liveDiag.pageErrors.slice(-5) : [],
                    consoleErrorsCount: Array.isArray(liveDiag.consoleErrors) ? liveDiag.consoleErrors.length : 0,
                    consoleErrors: Array.isArray(liveDiag.consoleErrors) ? liveDiag.consoleErrors.slice(-5) : [],
                    clsScore: auditReport?.summary?.clsScore ?? 0,
                    clsShiftCount: auditReport?.summary?.clsShiftCount ?? 0,
                  };
                }
              }
            } catch (err) {
              auditReport = null;
              auditError = String(err?.message || err).slice(0, 300);
            }
          }

          // 若指定了 clipSelector，先滚动到目标区域并计算裁剪框，再绘制标注，避免滚动导致标注坐标错位
          let precomputedClipBox = null;
          if (clipSelector && (captureScreenshot || annotations.length > 0)) {
            precomputedClipBox = await session.page.evaluate(measureClipSelectorInPage, {
              selector: clipSelector,
              includeScrollOffset: true,
              minSize: 1,
            });
            if (!precomputedClipBox) throw new Error(`clipSelector "${clipSelector}" did not match a visible element.`);
          }

          if (annotations.length > 0) {
            const tOverlay = performance.now();
            assertAllowedPage(session.page.url());
            const rendered = await session.page.evaluate(renderAnnotationsInPage, {
              containerId: ANNOTATE_CONTAINER_ID,
              items: annotations.map(item => ({
                ...(item.selector ? { selector: item.selector } : {}),
                ...(item.box ? { box: item.box } : {}),
                label: item.label,
                severity: item.severity ?? 'bug',
              })),
              styles: SEVERITY_STYLES,
              fullPage: Boolean(fullPage || precomputedClipBox),
              spotlight,
            });
            placed = Array.isArray(rendered) ? rendered : (rendered?.placed || []);
            missingAnnotations = Array.isArray(rendered?.missing) ? rendered.missing : [];
            overlayMs = Math.round(performance.now() - tOverlay);
          }

          if (annotations.length > 0 && placed.length === 0) {
            await session.page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
            const missingSummary = missingAnnotations.length
              ? ` Missing targets: ${missingAnnotations.map(item => `#${item.index}${item.label ? ` ${item.label}` : ''} (${item.reason})`).join(', ')}.`
              : '';
            throw new Error(`No annotation targets were visible in the viewport.${missingSummary}`);
          }

          let shouldRetrySpaNav = false;
          try {
            if (captureScreenshot || placed.length > 0) {
              if (grid) {
                await session.page.evaluate(renderCoordinateGridInPage, { containerId: COORD_GRID_CONTAINER_ID, step: gridStep }).catch(() => {});
              }
              if (session.page.url() !== finalUrl) {
                const nextUrl = session.page.url();
                if (inspectAttempt === 0 && isSameOrigin(finalUrl, nextUrl)) {
                  assertAllowedPage(nextUrl);
                  shouldRetrySpaNav = true;
                } else {
                  throw new Error('The page navigated before screenshot capture.');
                }
              }
              if (!shouldRetrySpaNav) {
                const tCap = performance.now();
                const capParams = { format: 'png', ...(fullPage ? { captureBeyondViewport: true } : {}) };
                if (precomputedClipBox) {
                  capParams.clip = precomputedClipBox;
                  capParams.captureBeyondViewport = true;
                } else if (clip) {
                  capParams.clip = { x: clip.x, y: clip.y, width: clip.width, height: clip.height, scale: 1 };
                }
                const capRes = await capturePairedScreenshot(session.page, capParams);
                pngBytes = Buffer.from(capRes.data, 'base64');
                if (session.page.url() !== finalUrl) {
                  const nextUrl = session.page.url();
                  if (inspectAttempt === 0 && isSameOrigin(finalUrl, nextUrl)) {
                    assertAllowedPage(nextUrl);
                    shouldRetrySpaNav = true;
                  } else {
                    throw new Error('The page navigated during screenshot capture.');
                  }
                }
                if (!shouldRetrySpaNav) {
                  captureMs = Math.round(performance.now() - tCap);
                  const tWrite = performance.now();
                  await mkdir(resolvedScreenshotDir, { recursive: true });
                  const stamp = new Date().toISOString().replace(/[:.]/g, '-');
                  const prefix = placed.length > 0 ? 'annotated' : 'capture';
                  screenshotPath = path.join(resolvedScreenshotDir, `${prefix}-${stamp}-${randomUUID().slice(0, 6)}.png`);
                  await writeFile(screenshotPath, pngBytes);
                  writeMs = Math.round(performance.now() - tWrite);
                }
              }
            }
          } finally {
            if (grid) {
              await session.page.evaluate(clearCoordinateGridInPage, COORD_GRID_CONTAINER_ID).catch(() => {});
            }
            if (placed.length > 0 && (!keepOpen || shouldRetrySpaNav) && (shouldRetrySpaNav || session.page.url() === finalUrl)) {
              const tClean = performance.now();
              await session.page.evaluate(clearAnnotationsInPage, ANNOTATE_CONTAINER_ID).catch(() => {});
              cleanupMs = Math.round(performance.now() - tClean);
            }
          }

          if (shouldRetrySpaNav) {
            await delay(250, undefined, { signal });
            continue;
          }
          if (session.page.url() !== finalUrl) {
            const nextUrl = session.page.url();
            if (inspectAttempt === 0 && isSameOrigin(finalUrl, nextUrl)) {
              assertAllowedPage(nextUrl);
              await delay(250, undefined, { signal });
              continue;
            }
            throw new Error('The page navigated during inspection. Retry against the intended page.');
          }
          break;
        }
        const diagnostics = compactDiagnostics(await session.getDiagnostics?.());
        const tFinish = performance.now();
        const tabCleanup = await closeSession(keepOpen);
        const tabCleanupMs = Math.round(performance.now() - tFinish);

        const elapsedMs = Math.round(performance.now() - started);
        const timings = {
          nativeConnectMs,
          gotoMs,
          ...(waitMs > 0 ? { waitMs } : {}),
          snapshotMs,
          overlayMs,
          captureMs,
          writeMs,
          cleanupMs,
          tabCleanupMs,
        };
        const diagnosticsCounts = summarizeDiagnosticsCounts(diagnostics);
        await trace?.record('task_completed', {
          tool: 'browser_inspect',
          provider: selected.name,
          url: safeTraceUrl(finalUrl),
          elapsedMs,
          timings,
          annotationsPlaced: placed.length,
          screenshotBytes: pngBytes?.length ?? 0,
          ...(diagnosticsCounts && { diagnosticsCounts }),
          tabCleanup: tabCleanup?.status,
        }).catch(() => {});
        if (trace) {
          await appendBrowserTraceIndex(recoveryRoot, {
            traceId: trace.id,
            ...traceCtx,
            tool: 'browser_inspect',
            ok: true,
            elapsedMs,
            provider: selected.name,
            url: safeTraceUrl(finalUrl),
            annotationsPlaced: placed.length,
            breakdownMs: {
              modelMs: 0,
              observeMs: Math.round(snapshotMs + captureMs + overlayMs + writeMs + cleanupMs),
              a11yMs: Math.round(snapshotMs),
              captureMs: Math.round(captureMs),
              actionMs: Math.round(gotoMs),
              settleMs: 0,
              waitMs: Math.round(waitMs),
              ipcMs: Math.round(nativeConnectMs + tabCleanupMs),
            },
            ...(diagnosticsCounts && { diagnosticsCounts }),
          }).catch(() => {});
        }

        const retainedId = tabCleanup?.status === 'kept_alive' ? getSessionId() : null;
        const output = {
          ...(trace && { traceId: trace.id }),
          ...(retainedId ? {
            sessionId: retainedId,
            sessionHealth: 'ready',
            sessionTtlMs: tabCleanup?.idleTtlMs ?? DEFAULT_IDLE_TTL_MS,
            ...(tabCleanup?.expiresAt ? { sessionExpiresAt: new Date(tabCleanup.expiresAt).toISOString() } : {}),
          } : {}),
          ...(sessionReused ? { sessionReused: true } : {}),
          ...(sessionRecovery && { sessionRecovery }),
          ...(attachedTab ? { attachedTab } : {}),
          url: finalUrl,
          provider: selected.name,
          tabCleanup,
          ...(missingAnnotations.length ? { annotationsMissing: missingAnnotations } : {}),
          ...(screenshotPath && {
            screenshot: {
              path: screenshotPath,
              bytes: pngBytes.length,
              ...(fullPage ? { fullPage: true } : {}),
              ...(clipSelector ? { clipSelector } : {}),
              ...(clip ? { clip } : {}),
              annotations: placed,
              ...(missingAnnotations.length ? { annotationsMissing: missingAnnotations } : {}),
            },
          }),
          ...(auditReport && !auditReport.error ? { audit: auditReport } : {}),
          ...(auditError ? { auditError } : {}),
          ...(diagnostics && { diagnostics }),
          snapshot: compactSnapshot(snap.formattedTree),
          elapsedMs,
          timings,
        };
        const content = [{ type: 'text', text: JSON.stringify(output) }];
        if (returnImages && pngBytes) {
          content.push({ type: 'image', mimeType: 'image/png', data: pngBytes.toString('base64') });
        }
        return { content, structuredContent: output };
      },
    });
  });

  server.registerTool('browser_guide', {
    description: [
      'Open a page in a paired Chrome tab and render real-time click-through onboarding highlight boxes, step badges, and instruction cards directly inside that tab (strictly tab-scoped, zero interference to other tabs).',
      'Set keepOpen=true (default) so the user can see and interact with the guided page directly, or returnImage=true to also capture a PNG snapshot with the live guide overlay.',
    ].join(' '),
    inputSchema: {
      startUrl: startUrl.describe('HTTP or HTTPS page to display onboarding guides on.'),
      markers: z.array(z.strictObject({
        selector: z.string().trim().min(1).max(300).optional().describe('CSS selector of the target element to highlight.'),
        box: z.strictObject({ x: z.number(), y: z.number(), width: z.number().min(8), height: z.number().min(8) }).optional(),
        step: z.string().max(24).optional(),
        title: z.string().max(120).optional(),
        instruction: z.string().max(300).optional(),
        style: z.enum(['action', 'focus', 'warning', 'ok']).optional(),
      })).min(1).max(12).describe('Onboarding guide markers to draw on the page.'),
      banner: z.string().max(300).optional().describe('Optional bottom onboarding banner text.'),
      provider: z.string().max(100).optional().describe('Registered Chrome profile provider name.'),
      keepOpen: z.boolean().optional().describe('Keep the guided tab open for human interaction (default true).'),
      foreground: z.boolean().optional().describe('Bring the guided tab to foreground (default true).'),
      returnImage: z.boolean().optional().describe('Also return a PNG screenshot of the guided page (default false).'),
    },
  }, async ({ startUrl: targetUrl, markers, banner, provider, keepOpen = true, foreground = true, returnImage = false }, extra) => {
    return await withDirectPairedSession({
      toolName: 'browser_guide',
      errorCode: 'BROWSER_GUIDE_FAILED',
      startUrl: targetUrl,
      provider,
      foreground,
      timeoutMs: 25_000,
      extraSignal: extra.signal,
      extraMeta: extra?._meta,
      execute: async ({ session, selected, trace, traceCtx, started, closeSession }) => {
        const finalGuideUrl = session.page.url() || targetUrl;
        assertAllowedPage(finalGuideUrl);
        const rendered = await session.page.evaluate(renderGuideInPage, {
          containerId: GUIDE_CONTAINER_ID,
          themes: GUIDE_STYLE_THEME,
          markers,
          banner: banner || '',
          interactiveNext: false,
        });
        let shotBase64;
        if (returnImage) {
          const png = await session.page.screenshot({ type: 'png' });
          shotBase64 = png.toString('base64');
        }
        const tabCleanup = await closeSession(keepOpen);
        const elapsedMs = Math.round(performance.now() - started);
        await trace?.record('task_completed', { tool: 'browser_guide', provider: selected.name, count: rendered.count, keepOpen, elapsedMs }).catch(() => {});
        if (trace) {
          await appendBrowserTraceIndex(recoveryRoot, {
            traceId: trace.id,
            ...traceCtx,
            tool: 'browser_guide',
            ok: true,
            elapsedMs,
            provider: selected.name,
            url: safeTraceUrl(finalGuideUrl),
          }).catch(() => {});
        }
        const payload = {
          ...(trace && { traceId: trace.id }),
          ok: true,
          url: finalGuideUrl,
          count: rendered.count,
          placed: rendered.placed ?? [],
          ...(banner ? { banner } : {}),
          keepOpen,
          elapsedMs,
          tabCleanup,
        };
        const content = [{ type: 'text', text: JSON.stringify(payload) }];
        if (shotBase64) content.push({ type: 'image', data: shotBase64, mimeType: 'image/png' });
        return { structuredContent: payload, content };
      },
    });
  });

  // ── 浏览器 Header Profiles 管理（按 Chrome Profile 独立分桶，与插件面板/cURL/JSON 双向同步） ──
  const headerItemSchema = z.strictObject({
    name: z.string().trim().min(1).max(128),
    value: z.string().max(1024),
    enabled: z.boolean().optional(),
  });

  async function resolveHeaderTargetProvider(latestConfig, requestedProvider, signal) {
    const enabled = (latestConfig.browserProviders ?? []).filter(
      item => item && item.enabled !== false && item.transport === 'stagehand-native' && PROVIDER_NAME_RE.test(String(item.name ?? '')),
    );
    if (requestedProvider) {
      const clean = requestedProvider.trim();
      if (!PROVIDER_NAME_RE.test(clean)) throw new Error(`Invalid Chrome profile provider name "${requestedProvider}".`);
      if (enabled.length > 0 && !enabled.some(p => p.name === clean)) {
        throw new Error(`Unknown Chrome profile provider "${clean}". Available: ${enabled.map(p => p.name).join(', ')}.`);
      }
      return clean;
    }
    if (enabled.length === 0) throw new Error('No stagehand-native Chrome profile is configured in local.json.');
    const candidates = enabled.filter(item => item.explicitOnly !== true);
    if (candidates.length === 1) return candidates[0].name;
    if (candidates.length === 0) throw new Error('Specify provider to manage headers for a Chrome window paired from the extension.');
    const online = [];
    for (const item of candidates) {
      const probe = await probeNativeProvider({ ...item, configFile }, { signal: signal ? AbortSignal.any([signal, AbortSignal.timeout(1500)]) : AbortSignal.timeout(1500) }).catch(() => ({ reachable: false }));
      if (probe.reachable) online.push(item.name);
    }
    if (online.length === 1) return online[0];
    throw new Error(`Multiple Chrome profiles configured (${enabled.map(p => p.name).join(', ')}). Specify provider to select which Chrome profile's header profiles to manage.`);
  }

  server.registerTool('browser_headers', {
    description: [
      'Manage per-Chrome-profile HTTP Header Profiles shared between the AAP Chrome extension panel, MCP browser tasks (lanePreset), JSON import/export, cURL and plain header lines.',
      'Each Chrome profile (provider) maintains its own independent set of header profiles, per-header toggles, a one-click manual injection toggle, and active profile selection (including null for empty config).',
      'Manual extension headers and toggles only apply to non-MCP tabs; MCP-controlled task tabs always ignore all manual extension settings.',
    ].join(' '),
    inputSchema: {
      op: z.enum([
        'list',
        'upsert',
        'delete',
        'toggle_header',
        'set_manual_active',
        'import',
        'export',
        'import_json',
        'export_json',
        'import_curl',
        'export_curl',
      ]).describe('Operation to perform on per-Chrome-profile Header Profiles.'),
      provider: z.string().trim().min(1).max(40).optional().describe('Target Chrome profile (provider) name. For list, omit to list all configured Chrome profiles; for write/export ops, auto-selected when only one eligible Chrome profile is configured or online; window-bound profiles require explicit selection.'),
      name: z.string().max(120).nullable().optional().describe('Header Profile name. For set_manual_active, pass null or empty string to switch manual tabs to empty config (does not affect MCP tasks).'),
      enabled: z.boolean().optional().describe('Enable/disable flag for op="toggle_header".'),
      masterEnabled: z.boolean().optional().describe('One-click manual injection toggle for non-MCP tabs in set_manual_active.'),
      activateForManualTabs: z.boolean().optional().describe('When true on upsert or header import, also set this profile active for non-MCP manual tabs (default false).'),
      headers: z.union([
        z.array(headerItemSchema).max(64),
        z.record(z.string().max(128), z.string().max(1024)),
      ]).optional().describe('Headers for op="upsert" (array of {name, value, enabled?} or key-value map).'),
      headerName: z.string().trim().min(1).max(128).optional().describe('Target header name for op="toggle_header".'),
      input: z.union([z.string().min(1).max(262_144), z.record(z.string(), z.unknown())]).optional().describe('For import: Key: Value lines, cURL, a JSON header map or Profile configuration. Use name to append to an existing profile or create one.'),
      format: z.enum(['kv', 'curl', 'json']).optional().describe('For export: kv (default), curl -H fragments, or JSON with profile names and toggles.'),
      json: z.union([z.string().max(262_144), z.record(z.string(), z.unknown())]).optional().describe('JSON payload (string or object) for op="import_json".'),
      strategy: z.enum(['merge', 'replace']).optional().describe('Profile JSON import strategy (default merge).'),
      scope: z.enum(['all', 'single']).optional().describe('Export scope: single (default for export) or all (JSON only, default for export_json).'),
      redactSensitive: z.boolean().optional().describe('Redact sensitive headers on export (default true).'),
      curl: z.string().min(1).max(65_536).optional().describe('cURL command or newline-separated Key: Value headers for op="import_curl".'),
      includeNoise: z.boolean().optional().describe('Include browser-managed headers when importing cURL or K-V (default false).'),
      url: z.string().trim().min(1).max(2048).optional().describe('Optional HTTP(S) URL for op="export_curl" to output a full curl command.'),
    },
  }, async (args, extra) => {
    const ok = payload => ({ structuredContent: payload, content: [{ type: 'text', text: JSON.stringify(payload) }] });
    const fail = (code, message) => ({
      isError: true,
      structuredContent: { ok: false, code, message },
      content: [{ type: 'text', text: JSON.stringify({ ok: false, code, message }) }],
    });
    try {
      const latestConfig = (await readState(configFile).catch(() => null)) ?? config;
      const enabledProviders = (latestConfig.browserProviders ?? []).filter(
        item => item && item.enabled !== false && item.transport === 'stagehand-native' && PROVIDER_NAME_RE.test(String(item.name ?? '')),
      );
      const { op } = args;

      if (op === 'list') {
        const targetNames = args.provider
          ? [await resolveHeaderTargetProvider(latestConfig, args.provider, extra?.signal)]
          : enabledProviders.map(p => p.name);
        const byProvider = [];
        for (const provName of targetNames) {
          const store = await readProviderHeaderStore(configFile, provName);
          byProvider.push(summarizeHeaderStoreForMcp(store, provName));
        }
        const legacyNames = latestConfig.lanePresets && typeof latestConfig.lanePresets === 'object'
          ? Object.keys(latestConfig.lanePresets)
          : [];
        return ok({
          ok: true,
          op,
          providers: byProvider,
          ...(legacyNames.length ? { legacyLocalJsonPresets: legacyNames } : {}),
        });
      }

      const targetProvider = await resolveHeaderTargetProvider(latestConfig, args.provider, extra?.signal);
      const store = await readProviderHeaderStore(configFile, targetProvider);

      const persistAndSync = async (nextStore, extraFields = {}) => {
        const saved = await writeProviderHeaderStore(configFile, targetProvider, nextStore);
        const sync = await notifyNativeProviderHeaderSync(configFile, targetProvider, {
          signal: extra?.signal ? AbortSignal.any([extra.signal, AbortSignal.timeout(2500)]) : AbortSignal.timeout(2500),
        });
        return ok({
          ok: true,
          op,
          provider: targetProvider,
          syncedToExtension: sync.synced && sync.pushed,
          syncReason: sync.synced ? 'pushed' : sync.reason,
          ...extraFields,
          summary: summarizeHeaderStoreForMcp(saved, targetProvider),
        });
      };

      if (op === 'export') {
        const format = args.format ?? 'kv';
        const scope = args.scope ?? 'single';
        if (scope === 'all' && format !== 'json') return fail('INVALID_ARGS', 'Only JSON supports scope="all".');
        const data = exportHeaderProfilesJson(store, {
          scope, profileName: args.name?.trim(), redactSensitive: args.redactSensitive !== false,
        });
        if (!data.profiles.length) return fail('HEADER_PROFILE_NOT_FOUND', 'Select a header profile or specify name.');
        return ok({ ok: true, op, provider: targetProvider, format, scope, text: formatHeaderExport(data, format) });
      }

      if (op === 'export_json') {
        const scope = args.scope === 'single' ? 'single' : 'all';
        const data = exportHeaderProfilesJson(store, {
          scope,
          profileName: typeof args.name === 'string' && args.name.trim() ? args.name.trim() : undefined,
          redactSensitive: args.redactSensitive !== false,
        });
        return ok({ ok: true, op, provider: targetProvider, scope, data, json: JSON.stringify(data, null, 2) });
      }

      if (op === 'export_curl') {
        const key = typeof args.name === 'string' && args.name.trim() ? args.name.trim().toLowerCase() : null;
        const prof = key
          ? store.profiles.find(p => p.name.toLowerCase() === key)
          : store.profiles.find(p => p.id === store.activeProfileId);
        if (!prof) {
          return fail('HEADER_PROFILE_NOT_FOUND', key
            ? `Header profile "${args.name}" not found in Chrome profile "${targetProvider}".`
            : `No active manual header profile in Chrome profile "${targetProvider}". Specify name.`);
        }
        const curlText = exportProfileAsCurl(prof, {
          url: args.url,
          redactSensitive: args.redactSensitive !== false,
        });
        return ok({
          ok: true,
          op,
          provider: targetProvider,
          profile: prof.name,
          curl: curlText,
          enabledHeadersCount: prof.headers.filter(h => h.enabled).length,
        });
      }

      if (op === 'upsert') {
        const cleanName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!cleanName) return fail('INVALID_ARGS', 'name is required for op="upsert".');
        const idx = store.profiles.findIndex(p => p.name.toLowerCase() === cleanName.toLowerCase());
        const existing = idx >= 0 ? store.profiles[idx] : null;
        const nextProf = normalizeHeaderProfile({
          id: existing?.id,
          name: cleanName,
          headers: args.headers !== undefined ? args.headers : (existing ? existing.headers : []),
        });
        const nextProfiles = [...store.profiles];
        if (idx >= 0) nextProfiles[idx] = nextProf;
        else nextProfiles.push(nextProf);
        const nextActiveId = args.activateForManualTabs === true ? nextProf.id : store.activeProfileId;
        return await persistAndSync({ ...store, profiles: nextProfiles, activeProfileId: nextActiveId }, {
          action: idx >= 0 ? 'updated' : 'created',
          profile: nextProf.name,
        });
      }

      if (op === 'delete') {
        const cleanName = typeof args.name === 'string' ? args.name.trim() : '';
        if (!cleanName) return fail('INVALID_ARGS', 'name is required for op="delete".');
        const idx = store.profiles.findIndex(p => p.name.toLowerCase() === cleanName.toLowerCase());
        if (idx < 0) return fail('HEADER_PROFILE_NOT_FOUND', `Header profile "${cleanName}" not found in "${targetProvider}".`);
        const target = store.profiles[idx];
        const nextProfiles = store.profiles.filter(p => p.id !== target.id);
        const nextActiveId = store.activeProfileId === target.id
          ? (idx > 0 ? (nextProfiles[idx - 1]?.id ?? null) : null)
          : store.activeProfileId;
        return await persistAndSync({ ...store, profiles: nextProfiles, activeProfileId: nextActiveId }, {
          deleted: target.name,
        });
      }

      if (op === 'toggle_header') {
        const cleanName = typeof args.name === 'string' ? args.name.trim() : '';
        const targetHeader = typeof args.headerName === 'string' ? args.headerName.trim().toLowerCase() : '';
        if (!cleanName || !targetHeader || typeof args.enabled !== 'boolean') {
          return fail('INVALID_ARGS', 'name, headerName, and boolean enabled are required for op="toggle_header".');
        }
        const idx = store.profiles.findIndex(p => p.name.toLowerCase() === cleanName.toLowerCase());
        if (idx < 0) return fail('HEADER_PROFILE_NOT_FOUND', `Header profile "${cleanName}" not found in "${targetProvider}".`);
        let matched = false;
        const nextHeaders = store.profiles[idx].headers.map(h => {
          if (h.name.trim().toLowerCase() === targetHeader) {
            matched = true;
            return { ...h, enabled: args.enabled };
          }
          return h;
        });
        if (!matched) {
          return fail('HEADER_NOT_FOUND', `Header "${args.headerName}" not found in profile "${store.profiles[idx].name}".`);
        }
        const nextProfiles = store.profiles.map((p, i) => (i === idx ? { ...p, headers: nextHeaders } : p));
        return await persistAndSync({ ...store, profiles: nextProfiles }, {
          profile: store.profiles[idx].name,
          headerName: args.headerName.trim(),
          enabled: args.enabled,
        });
      }

      if (op === 'set_manual_active') {
        let nextActiveId = store.activeProfileId;
        if (args.name !== undefined) {
          if (args.name === null || String(args.name).trim() === '') {
            nextActiveId = null;
          } else {
            const found = store.profiles.find(p => p.name.toLowerCase() === String(args.name).trim().toLowerCase());
            if (!found) return fail('HEADER_PROFILE_NOT_FOUND', `Header profile "${args.name}" not found in "${targetProvider}".`);
            nextActiveId = found.id;
          }
        }
        const nextMaster = args.masterEnabled !== undefined ? args.masterEnabled : store.masterEnabled;
        return await persistAndSync({ ...store, activeProfileId: nextActiveId, masterEnabled: nextMaster }, {
          activeProfile: nextActiveId ? store.profiles.find(p => p.id === nextActiveId)?.name ?? null : null,
          masterEnabled: nextMaster,
        });
      }

      if (op === 'import' && args.input === undefined) return fail('INVALID_ARGS', 'input is required for import.');
      const detected = op === 'import' ? parseHeaderInput(args.input) : null;
      const named = args.name?.trim();
      if (detected?.profiles?.length > 1 && named) return fail('INVALID_ARGS', 'Omit name for multiple profiles.');
      if (op === 'import_json' || (detected?.profiles && !named)) {
        if (!detected && args.json === undefined) return fail('INVALID_ARGS', 'json payload is required for op="import_json".');
        const imported = parseHeaderProfilesImport(detected ?? args.json);
        const applied = applyHeaderProfilesImport(store, imported, { strategy: args.strategy || 'merge' });
        return await persistAndSync(applied.store, {
          ...(detected && { format: detected.format }),
          strategy: args.strategy || 'merge',
          added: applied.added,
          updated: applied.updated,
          total: applied.total,
        });
      }

      if (op === 'import_curl' || detected) {
        if (!detected && !args.curl) return fail('INVALID_ARGS', 'curl string is required for op="import_curl".');
        if (detected && args.strategy === 'replace') return fail('INVALID_ARGS', 'Only profile JSON without name can replace all profiles.');
        const parsed = detected ? detected.headers ?? detected.profiles[0].headers : parseCurlHeaders(args.curl);
        const chosen = parsed.filter(item => !item.forbidden && !isMaskedHeader(item) && (args.includeNoise || !item.isNoise));
        if (chosen.length === 0) return fail('NO_HEADERS_EXTRACTED', 'No eligible HTTP headers were found.');
        let suffix = store.profiles.length + 1;
        const prefix = detected ? 'headers-import-' : 'curl-import-';
        while (!named && store.profiles.some(p => p.name.toLowerCase() === prefix + suffix)) suffix++;
        const cleanName = named || prefix + suffix;
        const idx = store.profiles.findIndex(p => p.name.toLowerCase() === cleanName.toLowerCase());
        const existingHeaders = idx >= 0 ? store.profiles[idx].headers.map(h => ({ ...h })) : [];
        for (const h of chosen) {
          const hIdx = existingHeaders.findIndex(e => e.name.trim().toLowerCase() === h.lower);
          if (hIdx >= 0) existingHeaders[hIdx] = { ...existingHeaders[hIdx], value: h.value, enabled: h.enabled !== false };
          else existingHeaders.push({ name: h.name, value: h.value, enabled: h.enabled !== false });
        }
        const nextProf = normalizeHeaderProfile({
          id: idx >= 0 ? store.profiles[idx].id : undefined,
          name: cleanName,
          headers: existingHeaders,
        });
        const nextProfiles = [...store.profiles];
        if (idx >= 0) nextProfiles[idx] = nextProf;
        else nextProfiles.push(nextProf);
        const nextActiveId = args.activateForManualTabs === true ? nextProf.id : store.activeProfileId;
        return await persistAndSync({ ...store, profiles: nextProfiles, activeProfileId: nextActiveId }, {
          profile: nextProf.name,
          ...(detected && { format: detected.format }),
          importedHeaders: chosen.map(h => h.name),
          skippedCount: parsed.length - chosen.length,
        });
      }

      return fail('INVALID_ARGS', `Unsupported op "${op}".`);
    } catch (error) {
      return fail('BROWSER_HEADERS_FAILED', String(error?.message || error));
    }
  });
}
