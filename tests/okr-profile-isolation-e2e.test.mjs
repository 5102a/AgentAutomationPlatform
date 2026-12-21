import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import test from 'node:test';
import { fileURLToPath } from 'node:url';

import {
  CASE_CATALOG,
  DEFAULT_SAMPLES,
  DEFAULT_TIMEOUT_MS,
  E2EValidationError,
  INVARIANT_CATALOG,
  SCHEMA,
  VERSION,
  auditRecordedRequests,
  buildCasesFromInvariants,
  buildHeaderAuditPlan,
  buildLoopbackShimSource,
  foreignTokensFor,
  parseArgs,
  patchExtensionWorker,
  resolveChromePath,
  scanTextForTokens,
  validateSummary,
} from '../scripts/okr-profile-isolation-e2e.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-profile-isolation-e2e.mjs', import.meta.url));
const WORKER_PATH = fileURLToPath(new URL('../mcp/browser_task/stagehand-extension/worker.js', import.meta.url));
const ORIGIN = 'http://127.0.0.1:4321';

function expectError(fn, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof E2EValidationError, `expected E2EValidationError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

function makeInvariants({
  failId = null,
  error = 'synthetic failure',
} = {}) {
  return INVARIANT_CATALOG.map(meta => ({
    id: meta.id,
    caseId: meta.caseId,
    passed: meta.id !== failId,
    ...(meta.id === failId ? { error } : { evidence: { synthetic: true } }),
  }));
}

function makeValidSummary({ failId = null, error = 'synthetic failure' } = {}) {
  const invariants = makeInvariants({ failId, error });
  const cases = buildCasesFromInvariants(invariants);
  const failed = invariants.filter(item => !item.passed).map(item => item.id);
  const passed = failed.length === 0;
  const casesPassed = cases.filter(item => item.passed).length;
  const invariantsPassed = invariants.filter(item => item.passed).length;
  const samples = DEFAULT_SAMPLES;
  const summary = {
    casesTotal: cases.length,
    casesPassed,
    casesFailed: cases.length - casesPassed,
    invariantsTotal: invariants.length,
    invariantsPassed,
    invariantsFailed: invariants.length - invariantsPassed,
    samplesConfigured: samples,
    requestsObserved: 30,
    headerAssertionsTotal: 12,
    headerAssertionsPassed: 12,
    headerAssertionsFailed: 0,
    crossLineLeaks: 0,
    headerCrossLeaks: 0,
    cookieCrossLeaks: 0,
    dnrScopedRulesAfterFinalClose: 0,
    dnrChildTabRuleResiduals: 0,
    dnrFailedOpenRuleResiduals: 0,
    dnrCrossProfileResidues: 0,
    dnrDuplicateRuleIds: 0,
    dnrMaxActiveScopedRules: 2,
    dnrResiduals: 0,
    dnrScopedRulesAfterTaskClose: 0,
    postDisconnectSuccesses: { required: samples, observed: samples, failed: 0 },
    childCycles: { required: samples * 2, completed: samples * 2 },
    cookieStorageIsolated: true,
    sessionTabLedgerIsolated: true,
    residualChromeProcesses: 0,
    tempDirsRemoved: true,
    durationMs: 42.5,
  };
  return {
    schema: SCHEMA,
    version: VERSION,
    ok: passed,
    passed,
    startedAt: '2026-12-21T00:00:00.000Z',
    durationMs: 42.5,
    commit: { sha: 'a'.repeat(40), branch: 'test-branch', dirty: false },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      chromeProduct: 'Chrome/158.0.8127.108',
      chromeRevision: '@test',
      chromeExecutableName: 'chrome.exe',
      profiles: ['profile-a', 'profile-b'].map(name => ({
        name,
        browserProduct: 'Chrome/158.0.8127.108',
        browserRevision: '@test',
        extensionId: 'bmkplgjdhmffemhekfojlngboolcnfaf',
        extensionVersion: '1.3.11',
        bridgeMode: 'isolated-temp-copy-loopback-websocket-shim',
        workerOriginalSha256: 'b'.repeat(64),
        workerPatchedSha256: 'c'.repeat(64),
        patchReplacements: 2,
        hello: { type: 'hello', laneHeaders: true },
      })),
    },
    config: {
      samples,
      timeoutMs: DEFAULT_TIMEOUT_MS,
      extensionId: 'bmkplgjdhmffemhekfojlngboolcnfaf',
      extensionVersion: '1.3.11',
      extensionManifestVersion: '1.3.11',
      extensionSourceSha256: 'b'.repeat(64),
      bridgeProtocol: 'loopback-websocket-json-frames (test)',
      manualRuleId: 200_000_000,
      scopedRuleIdStart: 1_000_000_000,
      chromeFlags: ['--no-proxy-server'],
    },
    network: {
      fixtureListenHost: '127.0.0.1',
      bridgeListenHost: '127.0.0.1',
      requestsObserved: 30,
      nonLoopbackHosts: 0,
      hostViolations: 0,
      chromeIsolationFlags: ['--no-proxy-server'],
      dnsResolverRuleApplied: true,
    },
    cases,
    invariants,
    failed,
    summary,
    cleanup: {
      profiles: [
        { name: 'profile-a', exited: true, terminated: true, forced: false, dirRemoved: true, residualProcesses: 0 },
        { name: 'profile-b', exited: true, terminated: true, forced: false, dirRemoved: true, residualProcesses: 0 },
      ],
      fixtureServerClosed: true,
      bridgeServerClosed: true,
      bridgesDisconnected: true,
      tempRootRemoved: true,
      residualChromeProcesses: 0,
    },
  };
}

function fixtureRequest(seq, pathname, headers = {}, host = '127.0.0.1:4321') {
  return { seq, path: pathname, method: 'GET', host, headers: { ...headers } };
}

function laneHeaders(letter) {
  return { 'x-lane-profile': `lane-${letter}`, 'x-lane-provider': `profile-${letter}` };
}

function manualHeaders(letter) {
  return { 'x-manual-profile': `manual-${letter}`, 'x-manual-only': `manual-${letter}-only` };
}

test('catalogs are internally consistent', () => {
  assert.equal(SCHEMA, 'aap.profile-isolation-e2e');
  assert.equal(VERSION, 1);
  assert.equal(CASE_CATALOG.length, 4);
  assert.equal(INVARIANT_CATALOG.length, 20);
  const ids = INVARIANT_CATALOG.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length, 'invariant ids must be unique');
  const caseIds = new Set(CASE_CATALOG.map(item => item.id));
  for (const meta of INVARIANT_CATALOG) assert.ok(caseIds.has(meta.caseId), `${meta.id} must reference a known case`);
  for (const caseId of caseIds) {
    assert.ok(INVARIANT_CATALOG.some(item => item.caseId === caseId), `${caseId} must have invariants`);
  }
});

test('parseArgs accepts defaults and valid option matrix', () => {
  assert.deepEqual(parseArgs([]), {
    help: false,
    json: false,
    out: null,
    samples: DEFAULT_SAMPLES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    chrome: null,
  });
  assert.deepEqual(
    parseArgs(['--json', '--samples', '5', '--timeout-ms=5000', '--out', 'evidence.json', '--chrome=C:/Chrome/chrome.exe']),
    {
      help: false,
      json: true,
      out: 'evidence.json',
      samples: 5,
      timeoutMs: 5000,
      chrome: 'C:/Chrome/chrome.exe',
    },
  );
  assert.equal(parseArgs(['--samples=1', '--samples=20']).samples, 20);
  assert.equal(parseArgs(['--help']).help, true);
});

test('parseArgs rejects invalid option matrix fail-closed', () => {
  const invalid = [
    ['--unknown'],
    ['positional'],
    ['--samples', '0'],
    ['--samples', '21'],
    ['--samples', '-1'],
    ['--samples', 'abc'],
    ['--samples', '1.5'],
    ['--samples'],
    ['--samples', '--json'],
    ['--timeout-ms', '499'],
    ['--timeout-ms', '120001'],
    ['--timeout-ms', 'x'],
    ['--out'],
    ['--out='],
    ['--chrome', '--json'],
    ['--json=1'],
    ['--help=1'],
    ['-h'],
    ['--'],
  ];
  for (const argv of invalid) {
    expectError(() => parseArgs(argv), 'INVALID_ARGS');
  }
});

test('resolveChromePath honors explicit, env and platform candidates', () => {
  const exists = candidate => candidate === 'C:/Chrome/chrome.exe' || candidate === '/usr/bin/google-chrome';
  assert.equal(resolveChromePath({ explicit: 'C:/Chrome/chrome.exe', exists }), 'C:/Chrome/chrome.exe');
  expectError(
    () => resolveChromePath({ explicit: 'C:/missing/chrome.exe', exists: () => false }),
    'CHROME_NOT_FOUND',
  );
  assert.equal(
    resolveChromePath({ envPath: 'C:/Chrome/chrome.exe', platform: 'linux', env: {}, exists }),
    'C:/Chrome/chrome.exe',
  );
  expectError(
    () => resolveChromePath({ envPath: 'C:/missing/chrome.exe', exists: () => false }),
    'CHROME_NOT_FOUND',
  );
  const probed = [];
  const win = resolveChromePath({
    platform: 'win32',
    env: { PROGRAMFILES: 'C:/Program Files', LOCALAPPDATA: 'C:/Users/example/AppData/Local' },
    exists: candidate => {
      probed.push(candidate);
      return candidate.endsWith('Google\\Chrome\\Application\\chrome.exe') || candidate.endsWith('Google/Chrome/Application/chrome.exe');
    },
  });
  assert.match(win, /Chrome[\\/]Application[\\/]chrome\.exe$/);
  assert.ok(probed.length > 0, 'must probe default Windows locations');
  assert.equal(
    resolveChromePath({ platform: 'linux', env: {}, exists: candidate => candidate === '/usr/bin/google-chrome' }),
    '/usr/bin/google-chrome',
  );
  expectError(() => resolveChromePath({ platform: 'linux', env: {}, exists: () => false }), 'CHROME_NOT_FOUND');
});

test('scanTextForTokens matches only whole token boundaries and is case-insensitive', () => {
  const tokens = ['lane-a', 'profile-a', 'cookie-a'];
  assert.deepEqual(scanTextForTokens('x-lane-profile: lane-a', tokens), ['lane-a']);
  assert.deepEqual(scanTextForTokens('LANE-A; x-lane-provider: PROFILE-A', tokens), ['lane-a', 'profile-a']);
  assert.deepEqual(scanTextForTokens('aap_profile_cookie=cookie-a', tokens), ['cookie-a']);
  assert.deepEqual(scanTextForTokens('lane-ab', tokens), []);
  assert.deepEqual(scanTextForTokens('x-profile-a', tokens), []);
  assert.deepEqual(scanTextForTokens('lane-a-profile-b', tokens), []);
  assert.deepEqual(scanTextForTokens('', tokens), []);
  assert.deepEqual(scanTextForTokens('anything', []), []);
});

test('buildHeaderAuditPlan requires loopback origin and computes foreign tokens', () => {
  const plan = buildHeaderAuditPlan(`${ORIGIN}/`);
  assert.equal(plan.origin, ORIGIN);
  assert.equal(plan.port, '4321');
  assert.deepEqual(foreignTokensFor(plan, 'profile-a'), ['lane-b', 'profile-b', 'manual-b', 'manual-b-only', 'cookie-b', 'storage-b', 'session-b', 'task-b']);
  assert.deepEqual(foreignTokensFor(plan, 'profile-b'), ['lane-a', 'profile-a', 'manual-a', 'manual-a-only', 'cookie-a', 'storage-a', 'session-a', 'task-a']);
  expectError(() => buildHeaderAuditPlan('https://example.com'), 'INVALID_ORIGIN');
  expectError(() => buildHeaderAuditPlan('http://localhost:4321'), 'INVALID_ORIGIN');
});

test('auditRecordedRequests accepts clean per-profile requests and ignores favicon', () => {
  const plan = buildHeaderAuditPlan(ORIGIN);
  const requests = [
    fixtureRequest(1, '/user/a/landing', { ...manualHeaders('a') }),
    fixtureRequest(2, '/user/a/final', { ...manualHeaders('a'), cookie: 'aap_profile_cookie=cookie-a' }),
    fixtureRequest(3, '/user/b/after', { ...manualHeaders('b'), cookie: 'aap_profile_cookie=cookie-b' }),
    fixtureRequest(4, '/lane-a/main', laneHeaders('a')),
    fixtureRequest(5, '/lane-a/fetch', laneHeaders('a')),
    fixtureRequest(6, '/lane-b/fetch', laneHeaders('b')),
    fixtureRequest(7, '/outside/a', {}),
    fixtureRequest(8, '/outside/b', {}),
    fixtureRequest(9, '/favicon.ico', {}),
  ];
  const audit = auditRecordedRequests(requests, plan, {
    requiredPaths: ['/user/a/final', '/lane-a/main', '/lane-b/fetch', '/outside/a'],
  });
  assert.equal(audit.assertions.every(item => item.passed), true, JSON.stringify(audit.assertions.filter(item => !item.passed)));
  assert.deepEqual(audit.leaks, []);
  assert.deepEqual(audit.unexpectedPaths, []);
  assert.deepEqual(audit.missingRequiredPaths, []);
  assert.equal(audit.ignoredFaviconCount, 1);
  assert.equal(audit.hostViolations, 0);
});

test('auditRecordedRequests detects header, manual, lane and path violations', () => {
  const plan = buildHeaderAuditPlan(ORIGIN);
  const leak = auditRecordedRequests([
    fixtureRequest(1, '/lane-a/main', { ...laneHeaders('a'), 'x-lane-provider': 'profile-b' }),
  ], plan);
  assert.equal(leak.leaks.length, 1);
  assert.equal(leak.leaks[0].bucket, 'header');
  assert.equal(leak.leaks[0].token, 'profile-b');
  assert.ok(leak.assertions.some(item => item.kind === 'lane_headers' && !item.passed));

  const manual = auditRecordedRequests([
    fixtureRequest(1, '/lane-a/main', { ...laneHeaders('a'), ...manualHeaders('a') }),
  ], plan);
  assert.ok(manual.assertions.some(item => item.kind === 'lane_no_manual' && !item.passed));

  const userLane = auditRecordedRequests([
    fixtureRequest(1, '/user/a/landing', { ...manualHeaders('a'), ...laneHeaders('a') }),
  ], plan);
  assert.ok(userLane.assertions.some(item => item.kind === 'user_no_lane' && !item.passed));

  const outside = auditRecordedRequests([
    fixtureRequest(1, '/outside/a', { 'x-lane-profile': 'lane-a' }),
  ], plan);
  assert.ok(outside.assertions.some(item => item.kind === 'outside_no_lane' && !item.passed));

  const missing = auditRecordedRequests([
    fixtureRequest(1, '/user/a/after', { ...manualHeaders('a') }),
  ], plan, { requiredPaths: ['/user/a/after', '/lane-b/main'] });
  assert.ok(missing.assertions.some(item => item.kind === 'user_cookie' && !item.passed));
  assert.deepEqual(missing.missingRequiredPaths, ['/lane-b/main']);
});

test('auditRecordedRequests detects cookie cross-profile leaks and host violations', () => {
  const plan = buildHeaderAuditPlan(ORIGIN);
  const cookieLeak = auditRecordedRequests([
    fixtureRequest(1, '/user/a/final', { ...manualHeaders('a'), cookie: 'aap_profile_cookie=cookie-b' }),
  ], plan);
  assert.ok(cookieLeak.assertions.some(item => item.kind === 'user_cookie' && !item.passed));
  assert.equal(cookieLeak.leaks.length, 1);
  assert.equal(cookieLeak.leaks[0].bucket, 'cookie');
  assert.equal(cookieLeak.leaks[0].token, 'cookie-b');

  const landingLeak = auditRecordedRequests([
    fixtureRequest(1, '/user/b/landing', { ...manualHeaders('b'), cookie: 'aap_profile_cookie=cookie-a' }),
  ], plan);
  assert.equal(landingLeak.leaks.length, 1);
  assert.equal(landingLeak.leaks[0].bucket, 'cookie');

  const host = auditRecordedRequests([
    fixtureRequest(1, '/outside/a', {}, 'evil.example:4321'),
  ], plan);
  assert.equal(host.hostViolations, 1);
  assert.ok(host.assertions.some(item => item.kind === 'loopback_host' && !item.passed));

  const unexpected = auditRecordedRequests([
    fixtureRequest(1, '/unknown/path', {}),
  ], plan);
  assert.equal(unexpected.unexpectedPaths.length, 1);
  assert.ok(unexpected.assertions.some(item => item.kind === 'unexpected_path' && !item.passed));
});

test('buildCasesFromInvariants derives case pass state and failed list ordering', () => {
  const failedId = 'web05.no_cross_line_leaks';
  const invariants = makeInvariants({ failId: failedId });
  const cases = buildCasesFromInvariants(invariants);
  assert.equal(cases.length, CASE_CATALOG.length);
  const web04 = cases.find(item => item.id === 'WEB-04');
  const web05 = cases.find(item => item.id === 'WEB-05');
  assert.equal(web04.passed, true);
  assert.equal(web05.passed, false);
  assert.deepEqual(web05.invariants.find(item => item.id === failedId), {
    id: failedId,
    passed: false,
    error: 'synthetic failure',
  });
  assert.equal(cases.every(item => item.invariants.length > 0), true);
});

test('patchExtensionWorker replaces only the single connectNative boundary', async () => {
  const source = await readFile(WORKER_PATH, 'utf8');
  const bridgeUrl = 'ws://127.0.0.1:12345/bridge?profile=profile-a&token=abc';
  const patched = patchExtensionWorker(source, bridgeUrl);
  assert.equal(patched.replacements, 2);
  assert.ok(patched.shimBytes > 0);
  assert.equal(patched.patched.includes('port = chrome.runtime.connectNative(HOST);'), false);
  assert.ok(patched.patched.includes('port = globalThis.__aapLoopbackConnectNative(HOST);'));
  assert.ok(patched.patched.includes(bridgeUrl));
  assert.ok(patched.patched.includes('globalThis.__aapLoopbackConnectNative = function'));
  const shim = buildLoopbackShimSource(bridgeUrl);
  assert.ok(shim.includes('new WebSocket(AAP_BRIDGE_URL)'));
  assert.ok(shim.includes('onDisconnect'));
  expectError(() => patchExtensionWorker('const x = 1;', bridgeUrl), 'EXTENSION_PATCH_FAILED');
  expectError(
    () => patchExtensionWorker(source + '\nport = chrome.runtime.connectNative(HOST);', bridgeUrl),
    'EXTENSION_PATCH_FAILED',
  );
});

test('validateSummary accepts passing and structurally valid failing summaries', () => {
  const passing = makeValidSummary();
  assert.equal(validateSummary(passing), true);
  const failing = makeValidSummary({ failId: 'web04.session_tab_ledger_isolated' });
  assert.equal(failing.passed, false);
  assert.deepEqual(failing.failed, ['web04.session_tab_ledger_isolated']);
  assert.equal(validateSummary(failing), true);
  const failingWithoutNetwork = makeValidSummary({ failId: 'web04.session_tab_ledger_isolated' });
  delete failingWithoutNetwork.network;
  assert.equal(validateSummary(failingWithoutNetwork), true);
});

test('validateSummary rejects fail-closed summary violations', () => {
  const mutate = fn => {
    const summary = makeValidSummary();
    fn(summary);
    return summary;
  };
  expectError(() => validateSummary(mutate(s => { s.schema = 'wrong'; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.version = 2; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.ok = false; })), 'PASSED_MISMATCH');
  expectError(() => validateSummary('not-an-object'), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.invariants[0].id = 'unknown.invariant'; })), 'UNKNOWN_INVARIANT');
  expectError(() => validateSummary(mutate(s => { s.invariants.pop(); })), 'MISSING_INVARIANT');
  expectError(() => validateSummary(mutate(s => { s.invariants[0].caseId = 'DNR-01'; })), 'INVALID_INVARIANT');
  expectError(() => validateSummary(mutate(s => { s.invariants[1].passed = false; })), 'INVALID_INVARIANT');
  expectError(() => validateSummary(mutate(s => { s.cases[0].passed = false; })), 'PASSED_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.failed = ['web04.extension_loaded_both']; })), 'FAILED_LIST_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.summary.invariantsPassed = 19; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.summary.headerAssertionsPassed = 11; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.summary.crossLineLeaks = 1;
    s.summary.headerCrossLeaks = 1;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.cookieStorageIsolated = false;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.sessionTabLedgerIsolated = false;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.dnrChildTabRuleResiduals = 1;
    s.summary.dnrResiduals = 0;
  })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.summary.dnrChildTabRuleResiduals = 1;
    s.summary.dnrResiduals = 1;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.summary.dnrDuplicateRuleIds = 1; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.summary.dnrMaxActiveScopedRules = 3; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.summary.cookieCrossLeaks = 1; s.summary.crossLineLeaks = 1; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.cookieCrossLeaks = 1;
    s.summary.headerCrossLeaks = 1;
    s.summary.crossLineLeaks = 3;
  })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.summary.residualChromeProcesses = 1;
    s.cleanup.residualChromeProcesses = 1;
    s.cleanup.profiles[0].residualProcesses = 1;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.cleanup.residualChromeProcesses = 1;
  })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.cleanup.profiles[0].dirRemoved = false;
    s.summary.tempDirsRemoved = false;
  })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.cleanup.profiles[0].dirRemoved = false;
    s.cleanup.tempRootRemoved = false;
    s.summary.tempDirsRemoved = false;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.headerAssertionsTotal = 0;
    s.summary.headerAssertionsPassed = 0;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.summary.headerAssertionsPassed = 5; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.summary.postDisconnectSuccesses.failed = 1; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => {
    s.summary.postDisconnectSuccesses.observed = 2;
    s.summary.postDisconnectSuccesses.failed = 1;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.childCycles.completed = 5;
  })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => {
    s.summary.samplesConfigured = 4;
    s.summary.postDisconnectSuccesses.required = 4;
    s.summary.postDisconnectSuccesses.observed = 4;
    s.summary.postDisconnectSuccesses.failed = 0;
  })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.cleanup.profiles.pop(); })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.cleanup.fixtureServerClosed = false; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.cleanup.tempRootRemoved = false; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.summary.dnrScopedRulesAfterTaskClose = 1; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.summary.dnrScopedRulesAfterTaskClose = -1; })), 'SUMMARY_FIELD_MISSING');
  expectError(() => validateSummary(mutate(s => { s.commit = null; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.commit.dirty = 'no'; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.runtime = null; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.runtime.profiles.pop(); })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.runtime.profiles[0].patchReplacements = -1; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.runtime.profiles[0].hello = 'bad'; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.config = []; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.config.samples = 4; })), 'COUNT_MISMATCH');
  expectError(() => validateSummary(mutate(s => { s.config.chromeFlags = []; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.config.extensionSourceSha256 = 'short'; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.network = null; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { delete s.network; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.network.requestsObserved = '30'; })), 'INVALID_SCHEMA');
  expectError(() => validateSummary(mutate(s => { s.network.nonLoopbackHosts = 1; })), 'NONZERO_RESIDUAL');
  expectError(() => validateSummary(mutate(s => { s.network.dnsResolverRuleApplied = false; })), 'NONZERO_RESIDUAL');
});

test('CLI exits 2 on invalid args and 1 with CHROME_NOT_FOUND when Chrome is missing', async t => {
  const badArgs = spawnSync(process.execPath, [SCRIPT_PATH, '--samples', '0'], { encoding: 'utf8', windowsHide: true });
  assert.equal(badArgs.status, 2);
  assert.match(badArgs.stderr, /INVALID_ARGS/);

  const missingChrome = path.join(os.tmpdir(), `aap-missing-chrome-${process.pid}-${Date.now()}`);
  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'aap-e2e-cli-test-'));
  t.after(() => rm(tempDir, { recursive: true, force: true }));
  const outPath = path.join(tempDir, 'missing.json');
  const missing = spawnSync(process.execPath, [SCRIPT_PATH, '--chrome', missingChrome, '--out', outPath], { encoding: 'utf8', windowsHide: true });
  assert.equal(missing.status, 1);
  const parsedStdout = JSON.parse(missing.stdout);
  const parsedStderr = JSON.parse(missing.stderr);
  assert.equal(parsedStdout.error.code, 'CHROME_NOT_FOUND');
  assert.equal(parsedStderr.error.code, 'CHROME_NOT_FOUND');
  const parsedFile = JSON.parse(await readFile(outPath, 'utf8'));
  assert.equal(parsedFile.ok, false);
  assert.equal(parsedFile.error.code, 'CHROME_NOT_FOUND');

  const shortHelp = spawnSync(process.execPath, [SCRIPT_PATH, '-h'], { encoding: 'utf8', windowsHide: true });
  assert.equal(shortHelp.status, 2);
  assert.match(shortHelp.stderr, /INVALID_ARGS/);
  const longHelp = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(longHelp.status, 0);
  assert.match(longHelp.stdout, /用法：node scripts\/okr-profile-isolation-e2e\.mjs/);
});
