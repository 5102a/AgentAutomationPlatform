/**
 * SDK driver bridge for the synthetic remote-stream adapter sample (AAP KR1.8).
 *
 * The adapter exposes either access method through the same `createAapSdk`
 * entry point:
 *   - browser interface: existing `createSyntheticFixtureDriver` (browser domain)
 *   - stream-only screens + directed input: `createRemoteSdkDriver` (host domain)
 * A combined driver routes each target/domain to the right driver, so callers
 * use one SDK instance for capabilities, target binding, scoped execution,
 * readback, cancellation and ledger inspection.
 */

import { createAapSdk, createSyntheticFixtureDriver } from '../../sdk/index.mjs';

const REMOTE_LIMITATIONS = Object.freeze([
  Object.freeze({
    code: 'SYNTHETIC_REMOTE_STREAM',
    reason: 'In-process synthetic stream frames and directed input only; no real AD, device, codec or desktop input.',
  }),
  Object.freeze({
    code: 'NO_SEMANTIC_TREE',
    reason: 'Stream-only access has no DOM/UI tree; controls come from synthetic observation layout.',
  }),
  Object.freeze({
    code: 'SCREEN_COORDINATES_ONLY',
    reason: 'Input targets viewport coordinates mapped to remote device pixels; selectors are synthetic control ids.',
  }),
]);

function remoteCapabilities() {
  return {
    name: 'remote-synthetic-stream',
    synthetic: true,
    domains: {
      browser: { available: false, operations: [], limitations: [] },
      desktop: { available: false, operations: [], limitations: [] },
      host: {
        available: true,
        operations: ['read_text', 'set_text', 'click'],
        limitations: REMOTE_LIMITATIONS.map(item => ({ ...item })),
      },
    },
    limitations: REMOTE_LIMITATIONS.map(item => ({ ...item })),
  };
}

function targetDescriptor(session) {
  return {
    domain: 'host',
    targetId: session.targetId,
    instanceToken: session.instanceToken,
    app: session.app,
    title: session.title,
    position: { x: 0, y: 0, width: session.viewport.width, height: session.viewport.height },
    device: { id: session.deviceId, screen: `stream-${session.sessionId}` },
    dispatchTarget: session.targetId,
    platform: session.platform,
    accessMethod: 'stream-only',
    focused: false,
    capabilities: { semanticTree: false, screenshotStream: true, coordinates: true },
  };
}

function outcomeFailure(code, message, extra = {}) {
  return {
    ok: false,
    effect: extra.effect ?? 'not_dispatched',
    error: { code, message },
    ...(extra.unconfirmed ? { unconfirmed: true } : {}),
    ...(extra.requiresRebind ? { requiresRebind: true } : {}),
  };
}

export function createRemoteSdkDriver(adapter) {
  if (!adapter || typeof adapter.observe !== 'function' || typeof adapter.act !== 'function') {
    throw new TypeError('createRemoteSdkDriver requires a synthetic remote adapter.');
  }
  const sessionByTargetId = targetId => adapter.listSessions().find(session => session.targetId === targetId) || null;

  return {
    name: 'remote-synthetic-stream',
    synthetic: true,
    getDevice() {
      return { id: 'synthetic-remote-host', screen: 'remote-stream' };
    },
    capabilities() {
      return remoteCapabilities();
    },
    listTargets({ domain, app } = {}) {
      if (domain && domain !== 'host') return [];
      return adapter.listSessions()
        .filter(session => !app || session.app === app)
        .map(targetDescriptor);
    },
    inspectTarget({ targetId } = {}) {
      if (typeof targetId !== 'string' || !targetId) return null;
      const session = sessionByTargetId(targetId);
      return session ? targetDescriptor(session) : null;
    },
    performAction(args = {}) {
      const { targetId, action, operationId, expectedInstanceToken, signal } = args;
      if (typeof targetId !== 'string' || !targetId) {
        return outcomeFailure('TARGET_NOT_FOUND', 'Remote driver requires a targetId.');
      }
      if (typeof operationId !== 'string' || !operationId) {
        return outcomeFailure('INVALID_ARGS', 'Remote driver requires an operationId.');
      }
      if (!action || typeof action !== 'object') {
        return outcomeFailure('INVALID_ACTION', 'Remote driver requires an action object.');
      }
      if (signal?.aborted) return outcomeFailure('TASK_CANCELLED', 'Operation cancelled before dispatch.');
      const session = sessionByTargetId(targetId);
      if (!session) return outcomeFailure('TARGET_UNAVAILABLE', 'Remote target no longer exists.', { requiresRebind: true });
      if (expectedInstanceToken && expectedInstanceToken !== session.instanceToken) {
        return outcomeFailure('TARGET_IDENTITY_CHANGED', 'Remote session identity changed; rebind required.', { requiresRebind: true });
      }
      const observation = adapter.observe(session.sessionId);
      if (!observation.ok) {
        const code = observation.error?.code || 'TARGET_UNAVAILABLE';
        const requiresRebind = code === 'SESSION_DISCONNECTED';
        return outcomeFailure(code, observation.error?.message || 'Remote session is not observable.', { requiresRebind });
      }
      if (signal?.aborted) return outcomeFailure('TASK_CANCELLED', 'Operation cancelled before dispatch.');
      const outcome = adapter.act({ observation, operationId, action, sessionId: session.sessionId });
      if (outcome.ok) {
        return {
          ok: true,
          effect: outcome.effect,
          result: outcome.result,
        };
      }
      const code = outcome.error?.code || 'ACTION_FAILED';
      const requiresRebind = code === 'TARGET_UNAVAILABLE' || code === 'TARGET_IDENTITY_CHANGED'
        || code === 'REBIND_REQUIRED';
      return outcomeFailure(code, outcome.error?.message || 'Remote action failed.', {
        effect: outcome.effect || 'not_dispatched',
        unconfirmed: Boolean(outcome.unconfirmed),
        requiresRebind,
      });
    },
    events() {
      return adapter.events().map(event => ({ ...event }));
    },
  };
}

export function createCombinedSdkDriver({ browserDriver, remoteDriver }) {
  if (!browserDriver || typeof browserDriver.listTargets !== 'function') {
    throw new TypeError('createCombinedSdkDriver requires a browser driver.');
  }
  if (!remoteDriver || typeof remoteDriver.performAction !== 'function') {
    throw new TypeError('createCombinedSdkDriver requires a remote driver.');
  }
  return {
    name: 'combined-browser-and-remote-synthetic',
    synthetic: true,
    getDevice() {
      return { id: 'combined-synthetic-host', screen: 'multi-surface' };
    },
    capabilities() {
      const browserCaps = browserDriver.capabilities() || {};
      const remoteCaps = remoteDriver.capabilities() || {};
      const browserDomain = browserCaps.domains?.browser || { available: false, operations: [], limitations: [] };
      const desktopDomain = browserCaps.domains?.desktop || { available: false, operations: [], limitations: [] };
      const hostDomain = remoteCaps.domains?.host || { available: false, operations: [], limitations: [] };
      const limitations = [];
      for (const item of [...(browserCaps.limitations || []), ...(remoteCaps.limitations || [])]) {
        if (!limitations.some(existing => existing.code === item.code)) limitations.push({ ...item });
      }
      return {
        name: 'combined-browser-and-remote-synthetic',
        synthetic: true,
        domains: {
          browser: {
            available: Boolean(browserDomain.available),
            operations: [...(browserDomain.operations || [])],
            limitations: [...(browserDomain.limitations || [])],
          },
          desktop: {
            available: Boolean(desktopDomain.available),
            operations: [...(desktopDomain.operations || [])],
            limitations: [...(desktopDomain.limitations || [])],
          },
          host: {
            available: Boolean(hostDomain.available),
            operations: [...(hostDomain.operations || [])],
            limitations: [...(hostDomain.limitations || [])],
          },
        },
        limitations,
      };
    },
    listTargets({ domain, app } = {}) {
      if (domain === 'host') return remoteDriver.listTargets({ domain, app });
      if (domain === 'browser' || domain === 'desktop') return browserDriver.listTargets({ domain, app });
      return [
        ...(browserDriver.listTargets({ app }) || []),
        ...(remoteDriver.listTargets({ app }) || []),
      ];
    },
    inspectTarget({ targetId } = {}) {
      const browser = browserDriver.inspectTarget({ targetId });
      if (browser) return browser;
      return remoteDriver.inspectTarget({ targetId });
    },
    performAction(args = {}) {
      const browser = browserDriver.inspectTarget({ targetId: args?.targetId });
      if (browser) return browserDriver.performAction(args);
      return remoteDriver.performAction(args);
    },
    events() {
      const browserEvents = typeof browserDriver.events === 'function' ? browserDriver.events() : [];
      return [...browserEvents, ...remoteDriver.events()];
    },
  };
}

export function createUnifiedRemoteSdk({ adapter, dataDir, env } = {}) {
  if (!dataDir) {
    throw new TypeError('createUnifiedRemoteSdk requires an isolated dataDir (ledger/trace writes must not touch user data).');
  }
  const browserDriver = createSyntheticFixtureDriver({ app: 'demo-web' });
  const remoteDriver = createRemoteSdkDriver(adapter);
  const driver = createCombinedSdkDriver({ browserDriver, remoteDriver });
  const sdk = createAapSdk({ driver, dataDir, ...(env ? { env } : {}) });
  return { sdk, driver, browserDriver, remoteDriver };
}
