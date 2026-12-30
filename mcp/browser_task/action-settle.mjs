import { setTimeout as delay } from 'node:timers/promises';
import { VERIFICATION_SCOPES, VERIFICATION_STATES } from '../shared/pulse-contract.mjs';
import { readPagePulseInPage } from './page-pulse.mjs';

const NOISE_RESOURCE_TYPES = new Set(['Image', 'Font', 'Stylesheet', 'Media', 'Other']);
const NOISE_URL_RE = /favicon\.ico|\.(?:png|jpe?g|gif|webp|svg|ico|woff2?|ttf|css|map)(?:\?|$)|(?:google-analytics|googletagmanager|doubleclick|sentry\.io|mixpanel|segment\.io|hotjar)/i;

/**
 * Classifies network failure diagnostics into `noise`, `dry_run_gate` (HTTP 428),
 * `business_error` (409/422/5xx or XHR/Fetch transport failure), or `warning`.
 */
export function classifyNetworkFailureSeverity(req) {
  if (!req || typeof req !== 'object') return 'warning';
  const status = typeof req.status === 'number' ? req.status : 0;
  if (status === 428) return 'dry_run_gate';

  const type = typeof req.type === 'string' ? req.type : '';
  const url = typeof req.url === 'string' ? req.url : '';
  if (NOISE_RESOURCE_TYPES.has(type) || (url && NOISE_URL_RE.test(url))) {
    return 'noise';
  }
  if (status === 409 || status === 422 || status >= 500) {
    return 'business_error';
  }
  if (!status && req.errorText && (!type || /^(?:Fetch|XHR|Document)$/i.test(type))) {
    return 'business_error';
  }
  return 'warning';
}

/**
 * Event-driven post-action / post-navigation settle loop replacing fixed sleeps.
 * Exits as soon as in-flight fetches = 0, visible busy indicators = 0,
 * finite animations = 0, and DOM mutations have stayed quiet for `quietMs`.
 */
export async function waitForAdaptiveSettle(page, {
  activeSession = null,
  signal,
  maxMs = 350,
  quietMs = 40,
  pollMs = 25,
  checkAnimations = true,
} = {}) {
  const started = performance.now();
  const hardDeadline = started + Math.max(0, Number(maxMs) || 0);
  let lastInFlight = 0;
  let lastBusy = 0;
  let lastAnimations = 0;
  let collectedTransients = [];

  while (true) {
    signal?.throwIfAborted?.();
    const [diag, pulse] = await Promise.all([
      activeSession?.getDiagnostics?.({ observationOnly: true }).catch(() => null),
      page?.evaluate?.(readPagePulseInPage, 0).catch(() => null),
    ]);
    signal?.throwIfAborted?.();
    lastInFlight = Number(diag?.networkObservation?.inFlightFetchCount || 0);
    lastBusy = Number(pulse?.busyCount || 0);
    lastAnimations = checkAnimations ? Number(pulse?.finiteAnimations || 0) : 0;
    if (Array.isArray(pulse?.transients) && pulse.transients.length > 0) {
      collectedTransients = pulse.transients;
    }

    const pulseQuiet = !pulse || !pulse.installed || Number(pulse.quietMs) >= quietMs;
    if (lastInFlight <= 0 && lastBusy <= 0 && lastAnimations <= 0 && pulseQuiet) {
      return {
        settled: true,
        waitedMs: Math.round(performance.now() - started),
        inFlightCount: lastInFlight,
        busyCount: lastBusy,
        finiteAnimations: lastAnimations,
        transients: collectedTransients,
      };
    }

    const remaining = hardDeadline - performance.now();
    if (remaining <= 0) {
      return {
        settled: false,
        waitedMs: Math.round(performance.now() - started),
        inFlightCount: lastInFlight,
        busyCount: lastBusy,
        finiteAnimations: lastAnimations,
        transients: collectedTransients,
      };
    }

    const quietRemaining = !pulseQuiet && !lastInFlight && !lastBusy && !lastAnimations
      ? quietMs - (Number(pulse.quietMs) || 0) : pollMs;
    const stepMs = Math.max(1, Math.min(pollMs, Math.ceil(remaining), Math.ceil(quietRemaining)));
    await delay(stepMs, undefined, signal ? { signal } : undefined);
  }
}

/**
 * Self-contained control-state probe serialized via `page.evaluate`.
 * Supports standard XPaths and `//`-delimited shadow-DOM piercing segments.
 */
export function verifyActionControlStateInPage({ xpath, op, expectedText, expectedValues, expectedFilesCount }) {
  const findByXPath = raw => {
    if (typeof raw !== 'string' || !raw) return null;
    const segments = raw.split('//');
    let scope = document;
    let doc = document;
    let el = null;
    for (let i = 0; i < segments.length; i += 1) {
      const seg = segments[i];
      if (!seg) return null;
      const expr = i === 0 ? seg : '.' + seg;
      try {
        el = doc.evaluate(expr, scope, null, 9, null).singleNodeValue;
      } catch {
        return null;
      }
      if (!el) return null;
      if (i < segments.length - 1) {
        scope = el.shadowRoot || el;
        doc = scope.ownerDocument || document;
      }
    }
    return el;
  };

  const el = findByXPath(xpath);
  if (!el || !el.isConnected) return null;
  const tag = String(el.tagName || '').toLowerCase();
  const type = String(el.type || '').toLowerCase();

  if (op === 'fill' || op === 'type') {
    const rawVal = ('value' in el && typeof el.value === 'string')
      ? el.value
      : (el.isContentEditable ? String(el.textContent || '') : null);
    if (rawVal === null) return null;
    const want = String(expectedText ?? '');
    const isSecret = type === 'password';
    const matched = want === ''
      ? rawVal === ''
      : (op === 'type' ? rawVal.includes(want) : rawVal === want);
    return {
      op,
      matched,
      masked: isSecret,
      actualSummary: isSecret ? `[masked len=${rawVal.length}]` : rawVal.slice(0, 80),
      expectedSummary: isSecret ? `[masked len=${want.length}]` : want.slice(0, 80),
    };
  }

  if (op === 'select' && tag === 'select') {
    const selected = Array.from(el.selectedOptions || []).map(opt => ({
      value: String(opt.value || ''),
      text: String(opt.textContent || '').trim(),
    }));
    const wantList = Array.isArray(expectedValues) ? expectedValues.map(v => String(v)) : [];
    const matched = wantList.length > 0 && wantList.every(w =>
      selected.some(s => s.value === w || s.text === w || s.text.includes(w)));
    return {
      op,
      matched,
      actualSummary: selected.map(s => s.text || s.value).join(', ').slice(0, 80),
      expectedSummary: wantList.join(', ').slice(0, 80),
    };
  }

  if (op === 'upload') {
    const count = el.files ? el.files.length : 0;
    const want = Number(expectedFilesCount) || 0;
    return {
      op,
      matched: want > 0 ? count === want : count > 0,
      actualSummary: `files=${count}`,
      expectedSummary: `files=${want}`,
    };
  }

  if (op === 'click') {
    const attrs = [];
    if (typeof el.checked === 'boolean' && (tag === 'input' || type === 'checkbox' || type === 'radio')) {
      attrs.push(`checked=${Boolean(el.checked)}`);
    }
    for (const name of ['aria-checked', 'aria-expanded', 'aria-selected', 'aria-pressed']) {
      const val = el.getAttribute?.(name);
      if (val === 'true' || val === 'false') attrs.push(`${name}=${val}`);
    }
    if ((tag === 'details' || tag === 'dialog') && typeof el.open === 'boolean') {
      attrs.push(`open=${Boolean(el.open)}`);
    }
    if (attrs.length === 0) return null;
    return {
      op,
      matched: true,
      actualSummary: attrs.join(' '),
      expectedSummary: attrs.join(' '),
    };
  }

  return null;
}

/**
 * Probes post-action control truth in the browser DOM to detect silent state
 * rollbacks (React/Vue controlled inputs) or confirm state updates in place.
 */
export async function verifyActionControlState(page, { xpath, action } = {}) {
  if (!page?.evaluate || !xpath || !action?.op) return null;
  if (!['fill', 'type', 'select', 'click', 'upload'].includes(action.op)) return null;

  const expectedText = action.op === 'fill' || action.op === 'type'
    ? (action.text ?? action.value ?? '')
    : undefined;
  const expectedValues = action.op === 'select' ? action.values : undefined;
  const expectedFilesCount = action.op === 'upload' && Array.isArray(action.files) ? action.files.length : undefined;

  const raw = await page.evaluate(verifyActionControlStateInPage, {
    xpath,
    op: action.op,
    expectedText,
    expectedValues,
    expectedFilesCount,
  }).catch(() => null);

  if (!raw || typeof raw !== 'object') return null;
  return {
    scope: VERIFICATION_SCOPES.TARGET_DOM,
    state: raw.matched ? VERIFICATION_STATES.VERIFIED : VERIFICATION_STATES.FAILED,
    matched: Boolean(raw.matched),
    op: raw.op,
    id: action.id,
    actual: raw.actualSummary,
    expected: raw.expectedSummary,
  };
}

export function formatActionVerificationBanner(verifications = [], { maxItems = 3 } = {}) {
  if (!Array.isArray(verifications) || verifications.length === 0) return '';
  const slice = verifications.slice(-Math.max(1, maxItems));
  return slice.map(v => {
    const tag = v.matched ? 'ACTION VERIFIED (control)' : 'ACTION CONTRADICTED (control)';
    const ref = v.id ? `${v.op}[${v.id}]` : v.op;
    return v.matched
      ? `[${tag}: ${ref} -> ${v.actual}]\n`
      : `[${tag}: ${ref} actual="${v.actual}" expected="${v.expected}" — input may have reverted or been rejected by page state.]\n`;
  }).join('');
}
