import assert from 'node:assert/strict';
import { test } from 'node:test';
import { runInNewContext } from 'node:vm';
import { VERIFICATION_STATES } from '../shared/pulse-contract.mjs';
import {
  classifyNetworkFailureSeverity,
  formatActionVerificationBanner,
  verifyActionControlState,
  verifyActionControlStateInPage,
  waitForAdaptiveSettle,
} from './action-settle.mjs';
import { runBrowserBatch } from './browser-batch.mjs';
import { formatTransientEventsBanner, installPagePulseInPage, readPagePulseInPage } from './page-pulse.mjs';

test('waitForAdaptiveSettle exits immediately when quiet and waits for in-flight fetches to clear', async () => {
  let inFlight = 0;
  let calls = 0;
  const fakePage = {
    async evaluate() {
      return { installed: true, mutationCount: 0, quietMs: 80, busyCount: 0, finiteAnimations: 0, transients: [] };
    },
  };
  const quietRes = await waitForAdaptiveSettle(fakePage, {
    activeSession: { getDiagnostics: async () => ({ networkObservation: { inFlightFetchCount: 0 } }) },
    maxMs: 350,
    quietMs: 40,
  });
  assert.equal(quietRes.settled, true);
  assert.ok(quietRes.waitedMs < 80);

  inFlight = 1;
  const waitedRes = await waitForAdaptiveSettle(fakePage, {
    activeSession: {
      getDiagnostics: async () => {
        calls += 1;
        if (calls >= 3) inFlight = 0;
        return { networkObservation: { inFlightFetchCount: inFlight } };
      },
    },
    maxMs: 400,
    quietMs: 40,
    pollMs: 15,
  });
  assert.equal(waitedRes.settled, true);
  assert.ok(calls >= 3);
});

test('classifyNetworkFailureSeverity distinguishes noise, HTTP 428 dry-run gate, and business errors', () => {
  assert.equal(classifyNetworkFailureSeverity({ status: 428, type: 'XHR', url: 'https://api.test/pay' }), 'dry_run_gate');
  assert.equal(classifyNetworkFailureSeverity({ status: 404, type: 'Image', url: 'https://cdn.test/logo.png' }), 'noise');
  assert.equal(classifyNetworkFailureSeverity({ status: 404, url: 'https://app.test/favicon.ico' }), 'noise');
  assert.equal(classifyNetworkFailureSeverity({ status: 500, type: 'Fetch', url: 'https://api.test/orders' }), 'business_error');
  assert.equal(classifyNetworkFailureSeverity({ status: 409, type: 'XHR', url: 'https://api.test/orders' }), 'business_error');
  assert.equal(classifyNetworkFailureSeverity({ errorText: 'net::ERR_FAILED', type: 'Fetch' }), 'business_error');
});

test('verifyActionControlState detects controlled input rollback, masks passwords, and verifies selects/checkboxes', async () => {
  const makePage = el => ({
    async evaluate(fn, arg) {
      return runInNewContext(`(${fn.toString()})(arg)`, {
        arg,
        document: {
          evaluate: () => ({ singleNodeValue: el }),
        },
      });
    },
  });

  const revertedInput = { isConnected: true, tagName: 'INPUT', type: 'text', value: '' };
  const contradicted = await verifyActionControlState(makePage(revertedInput), {
    xpath: '/html/body/input[1]',
    action: { op: 'fill', id: '0-1', text: 'Alice' },
  });
  assert.equal(contradicted.state, VERIFICATION_STATES.FAILED);
  assert.equal(contradicted.matched, false);
  assert.match(formatActionVerificationBanner([contradicted]), /ACTION CONTRADICTED \(control\)/);

  const secretInput = { isConnected: true, tagName: 'INPUT', type: 'password', value: 'SuperSecret123' };
  const masked = await verifyActionControlState(makePage(secretInput), {
    xpath: '/html/body/input[2]',
    action: { op: 'fill', id: '0-2', text: 'SuperSecret123' },
  });
  assert.equal(masked.state, VERIFICATION_STATES.VERIFIED);
  assert.equal(masked.matched, true);
  assert.doesNotMatch(JSON.stringify(masked), /SuperSecret123/);
  assert.match(masked.actual, /masked len=14/);

  const checkbox = {
    isConnected: true,
    tagName: 'INPUT',
    type: 'checkbox',
    checked: true,
    getAttribute: () => null,
  };
  const clicked = await verifyActionControlState(makePage(checkbox), {
    xpath: '/html/body/input[3]',
    action: { op: 'click', id: '0-3' },
  });
  assert.equal(clicked.matched, true);
  assert.match(formatActionVerificationBanner([clicked]), /checked=true/);
  assert.equal(typeof verifyActionControlStateInPage, 'function');
});

test('installPagePulseInPage captures transient status alerts without touching layout geometry APIs', () => {
  let observerCb = null;
  class MockMutationObserver {
    constructor(cb) { observerCb = cb; }
    observe() {}
  }
  const sandbox = {
    globalThis: {},
    performance: { now: () => 1234 },
    MutationObserver: MockMutationObserver,
    document: {
      documentElement: {},
      querySelectorAll: () => [],
      getBoundingClientRect: () => { throw new Error('Must not call layout API in observer'); },
    },
  };
  sandbox.globalThis = sandbox;

  const installed = runInNewContext(`(${installPagePulseInPage.toString()})()`, sandbox);
  assert.equal(installed.installed, true);

  observerCb([{
    type: 'childList',
    addedNodes: [{
      nodeType: 1,
      className: 'toast-success',
      textContent: 'Saved changes successfully',
      getAttribute: name => (name === 'role' ? 'status' : null),
      hasAttribute: () => false,
      getBoundingClientRect() { throw new Error('Layout thrashing detected!'); },
    }],
  }]);

  const pulse = runInNewContext(`(${readPagePulseInPage.toString()})(0)`, sandbox);
  assert.equal(pulse.mutationCount, 1);
  assert.equal(pulse.transients.length, 1);
  assert.match(formatTransientEventsBanner(pulse.transients), /\[TRANSIENT EVENT: status "Saved changes successfully"\]/);
});

test('runBrowserBatch check step throws BATCH_VERIFY_FAILED with effect=unknown when checkbox refuses to toggle', async () => {
  const lockedCheckboxPage = {
    url: () => 'https://app.test/settings',
    async evaluate(fn, arg) {
      if (arg && arg.step?.op === 'check') {
        if (arg.probe === 'locate') return { status: 'ok', geo: { x: 10, y: 10, hitSelf: true, inViewport: true } };
        if (arg.probe === true) return { status: 'ok' };
        return { status: 'check_mismatch', checked: false, expected: true };
      }
      return null;
    },
  };

  await assert.rejects(
    () => runBrowserBatch(
      lockedCheckboxPage,
      [{ op: 'check', selector: '#agree', checked: true }],
      'https://app.test/settings',
      AbortSignal.timeout(3000),
    ),
    err => /BATCH_VERIFY_FAILED/.test(err.message) && err.batch?.effect === 'unknown',
  );
});

test('readPagePulseInPage ignores self-injected aap-visual ripple animations', () => {
  const sandbox = {
    globalThis: {},
    performance: { now: () => 500 },
    document: {
      querySelectorAll: () => [],
      getAnimations: () => [
        {
          playState: 'running',
          effect: {
            target: { tagName: 'AAP-VISUAL', id: '__browser_task_click_ring' },
            getComputedTiming: () => ({ endTime: 560 }),
          },
        },
        {
          playState: 'running',
          effect: {
            target: { tagName: 'BUTTON', id: 'submit-btn', closest: () => null },
            getComputedTiming: () => ({ endTime: 300 }),
          },
        },
      ],
    },
  };
  sandbox.globalThis = sandbox;
  const pulse = runInNewContext(`(${readPagePulseInPage.toString()})(0)`, sandbox);
  assert.equal(pulse.finiteAnimations, 1);
});

test('settle starts both observations together and respects cancellation during a probe', async () => {
  const abort = new AbortController();
  let pulseStarted = false;
  const page = { async evaluate() { pulseStarted = true; abort.abort(); } };
  let concurrent = false;
  const activeSession = { async getDiagnostics() { await Promise.resolve(); concurrent = pulseStarted; } };
  await assert.rejects(waitForAdaptiveSettle(page, { activeSession, signal: abort.signal }), { name: 'AbortError' });
  assert.equal(concurrent, true);
});
