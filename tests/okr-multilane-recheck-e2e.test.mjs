import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import net from 'node:net';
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
  MAX_SAMPLES,
  MAX_TIMEOUT_MS,
  MIN_TIMEOUT_MS,
  SCHEMA,
  VERSION,
  auditRequests,
  buildCasesFromInvariants,
  buildIsolatedChromeArgs,
  computeExitCode,
  createLaneFixtureServer,
  parseArgs,
  resolveChromePath,
  validateSummary,
} from '../scripts/okr-multilane-recheck-e2e.mjs';

const SCRIPT_PATH = fileURLToPath(new URL('../scripts/okr-multilane-recheck-e2e.mjs', import.meta.url));

function expectError(fn, code) {
  assert.throws(fn, error => {
    assert.ok(error instanceof E2EValidationError, `expected E2EValidationError, got ${error}`);
    assert.equal(error.code, code, error.message);
    return true;
  });
}

function makeInvariants({ failId = null, error = 'synthetic failure' } = {}) {
  return INVARIANT_CATALOG.map(meta => ({
    id: meta.id,
    caseId: meta.caseId,
    passed: meta.id !== failId,
    ...(meta.id === failId ? { error } : { evidence: { synthetic: true } }),
  }));
}

function makePlan(port = 4321) {
  return {
    expectedHost: `127.0.0.1:${port}`,
    clients: {
      'client-a': { lane: 'lane-a' },
      'client-b': { lane: 'lane-b' },
    },
    lanes: ['lane-a', 'lane-b'],
    requiredPaths: ['/', '/api/state', '/api/event', '/api/stream'],
  };
}

function makeRequest(overrides = {}) {
  return {
    seq: 1,
    method: 'GET',
    path: '/api/state',
    host: '127.0.0.1:4321',
    headerClientId: 'client-a',
    headerLane: 'lane-a',
    query: { client: 'client-a', lane: 'lane-a' },
    body: null,
    outcome: 'ok',
    ...overrides,
  };
}

function makeValidSummary({ failId = null } = {}) {
  const invariants = makeInvariants({ failId });
  const cases = buildCasesFromInvariants(invariants);
  const failedIds = invariants.filter(item => !item.passed).map(item => item.id);
  const passed = failedIds.length === 0;
  const casesPassed = cases.filter(item => item.passed).length;
  const invariantsPassed = invariants.filter(item => item.passed).length;
  const profiles = [
    { name: 'profile-a', clientId: 'client-a', lane: 'lane-a', viewportMode: 'desktop', apiBehavior: 'loopback-ok' },
    { name: 'profile-b', clientId: 'client-b', lane: 'lane-b', viewportMode: 'mobile', apiBehavior: 'timeout-simulated' },
  ];
  const config = {
    samples: DEFAULT_SAMPLES,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    port: 0,
    loopbackOnly: true,
    realExtensionLoaded: false,
    realUserProfile: false,
    realDevice: false,
    externalNetwork: false,
    realModel: false,
    chromeFlags: [
      '--headless=new',
      '--disable-extensions',
      '--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      '--remote-debugging-port=0',
    ],
    profiles,
  };
  const network = {
    expectedHost: '127.0.0.1:4321',
    hostViolations: 0,
    nonLoopbackRequests: 0,
    cdpRequestsObserved: 40,
    requestAudit: {
      total: 40,
      passed: 40,
      failed: 0,
      laneHeaderLeaks: 0,
      clientHeaderLeaks: 0,
      bodyLaneMismatches: 0,
      crossClientLeaks: 0,
      unexpectedPaths: [],
      missingRequiredPaths: [],
    },
  };
  const cleanup = {
    profiles: profiles.map(item => ({
      name: item.name,
      exited: true,
      dirRemoved: true,
      forced: false,
      residualProcesses: 0,
    })),
    serverClosed: true,
    tempDirsRemoved: true,
    residualChromeProcesses: 0,
    errors: [],
  };
  const summary = {
    schema: SCHEMA,
    version: VERSION,
    ok: passed,
    passed,
    exitCode: passed ? 0 : 1,
    startedAt: '2026-12-21T00:00:00.000Z',
    finishedAt: '2026-12-21T00:00:08.000Z',
    durationMs: 8000,
    commit: { sha: 'a'.repeat(40), branch: 'test-branch', subject: 'test', dirty: false },
    runtime: {
      node: process.version,
      platform: process.platform,
      arch: process.arch,
      chromeExecutableName: 'chrome.exe',
      chromeProduct: 'Chrome/158.0.0.0',
      chromeRevision: '@test',
      profiles: profiles.map(item => ({
        name: item.name,
        clientId: item.clientId,
        lane: item.lane,
        viewportMode: item.viewportMode,
        browserProduct: 'Chrome/158.0.0.0',
      })),
    },
    config,
    samples: [{
      index: 1,
      passed,
      durationMs: 8000,
      requestsObserved: 40,
      residualChromeProcesses: 0,
    }],
    cases,
    invariants,
    failed: failedIds,
    summary: {
      casesTotal: cases.length,
      casesPassed,
      casesFailed: cases.length - casesPassed,
      invariantsTotal: invariants.length,
      invariantsPassed,
      invariantsFailed: invariants.length - invariantsPassed,
      samplesConfigured: DEFAULT_SAMPLES,
      samplesCompleted: DEFAULT_SAMPLES,
      requestsObserved: 40,
      loopbackRequests: 40,
      nonLoopbackRequests: 0,
      hostViolations: 0,
      cdpRequestsObserved: 40,
      requestAuditTotal: 40,
      requestAuditPassed: 40,
      requestAuditFailed: 0,
      laneHeaderLeaks: 0,
      clientHeaderLeaks: 0,
      bodyLaneMismatches: 0,
      crossClientLeaks: 0,
      crossTalkTotal: 0,
      timeoutResponsesObserved: 1,
      timeoutRecovered: 1,
      disconnectObserved: 2,
      reconnectRecovered: 2,
      reconnectDuplicates: 0,
      annotationChecksPassed: 12,
      annotationChecksFailed: 0,
      auditProgramIssuesBeforeFix: 1,
      auditVerifyResolvedAfterFix: 1,
      incomparableContextNotResolved: 1,
      consoleErrors: 0,
      pageErrors: 0,
      unexpectedFailedRequests: 0,
      expectedAbortedRequests: 1,
      residualChromeProcesses: 0,
      profilesRemoved: true,
      serverClosed: true,
      tempDirsRemoved: true,
    },
    network,
    cleanup,
    limitations: ['synthetic evidence for schema validation only'],
    failures: failedIds.map(id => `${id}: synthetic failure`),
    fatalError: null,
  };
  return summary;
}

function syntheticPassingRequests() {
  return [
    { seq: 1, method: 'GET', path: '/', host: '127.0.0.1:4321', headerClientId: null, headerLane: null, query: { client: 'client-a', lane: 'lane-a' }, body: null, outcome: 'ok' },
    { seq: 2, method: 'GET', path: '/', host: '127.0.0.1:4321', headerClientId: null, headerLane: null, query: { client: 'client-b', lane: 'lane-b' }, body: null, outcome: 'ok' },
    { seq: 3, method: 'GET', path: '/api/state', host: '127.0.0.1:4321', headerClientId: 'client-a', headerLane: 'lane-a', query: { client: 'client-a', lane: 'lane-a' }, body: null, outcome: 'ok' },
    { seq: 4, method: 'GET', path: '/api/state', host: '127.0.0.1:4321', headerClientId: 'client-b', headerLane: 'lane-b', query: { client: 'client-b', lane: 'lane-b' }, body: null, outcome: 'timeout_simulated' },
    { seq: 5, method: 'POST', path: '/api/event', host: '127.0.0.1:4321', headerClientId: 'client-a', headerLane: 'lane-b', query: {}, body: { eventId: 'client-a-evt-1', clientId: 'client-a', lane: 'lane-b', action: 'primary' }, outcome: 'ok' },
    { seq: 6, method: 'GET', path: '/api/stream', host: '127.0.0.1:4321', headerClientId: 'client-a', headerLane: 'lane-a', query: { client: 'client-a', since: '0' }, body: null, outcome: 'stream_opened' },
    { seq: 7, method: 'GET', path: '/favicon.ico', host: '127.0.0.1:4321', headerClientId: null, headerLane: null, query: {}, body: null, outcome: 'ok' },
  ];
}

test('parseArgs defaults, supported flags and fail-closed invalid arguments', () => {
  const defaults = parseArgs([]);
  assert.equal(defaults.help, false);
  assert.equal(defaults.out, null);
  assert.equal(defaults.browser, null);
  assert.equal(defaults.samples, DEFAULT_SAMPLES);
  assert.equal(defaults.timeoutMs, DEFAULT_TIMEOUT_MS);
  assert.equal(defaults.port, 0);

  const parsed = parseArgs([
    '--out', 'evidence.json',
    '--browser=C:/Program Files/Google/Chrome/Application/chrome.exe',
    '--samples', '2',
    '--timeout-ms=15000',
    '--port', '4321',
    '--json',
  ]);
  assert.equal(parsed.out, 'evidence.json');
  assert.equal(parsed.browser, 'C:/Program Files/Google/Chrome/Application/chrome.exe');
  assert.equal(parsed.samples, 2);
  assert.equal(parsed.timeoutMs, 15000);
  assert.equal(parsed.port, 4321);
  assert.equal(parsed.json, true);

  const chromeAlias = parseArgs(['--chrome', 'chrome.exe']);
  assert.equal(chromeAlias.browser, 'chrome.exe');
  assert.equal(parseArgs(['--help']).help, true);

  for (const argv of [
    ['--bogus'],
    ['--out'],
    ['--out='],
    ['--browser', '--json'],
    ['positional'],
    ['--'],
    ['--samples', '0'],
    ['--samples', String(MAX_SAMPLES + 1)],
    ['--samples', 'abc'],
    ['--timeout-ms', String(MIN_TIMEOUT_MS - 1)],
    ['--timeout-ms', String(MAX_TIMEOUT_MS + 1)],
    ['--timeout-ms', 'abc'],
    ['--port', '65536'],
    ['--port', '-1'],
    ['--port', 'abc'],
    ['--json=1'],
    ['--browser', 'a.exe', '--chrome', 'b.exe'],
  ]) {
    expectError(() => parseArgs(argv), 'INVALID_ARGS');
  }
});

test('resolveChromePath fails closed and never falls back to a user profile', () => {
  const existing = 'C:/fake/chrome.exe';
  assert.equal(resolveChromePath({ explicit: existing, exists: p => p === existing }), existing);
  expectError(() => resolveChromePath({ explicit: 'C:/missing/chrome.exe', exists: () => false }), 'CHROME_NOT_FOUND');
  expectError(() => resolveChromePath({ envPath: 'C:/missing/chrome.exe', exists: () => false }), 'CHROME_NOT_FOUND');

  const candidates = [];
  const found = resolveChromePath({
    platform: 'win32',
    env: { ProgramFiles: 'C:/Program Files', 'ProgramFiles(x86)': 'C:/Program Files (x86)', LOCALAPPDATA: 'C:/Users/demo/AppData/Local' },
    exists: candidate => {
      candidates.push(candidate);
      return candidate === 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe';
    },
  });
  assert.equal(found, 'C:/Program Files (x86)/Microsoft/Edge/Application/msedge.exe');
  assert.ok(candidates.every(candidate => !candidate.includes('User Data')));

  expectError(() => resolveChromePath({ platform: 'linux', env: {}, exists: () => false }), 'CHROME_NOT_FOUND');
});

test('buildIsolatedChromeArgs pins headless, temp profile, extension disable and loopback-only DNS', () => {
  const profileDir = path.join(os.tmpdir(), 'aap-mlane-test-profile');
  const args = buildIsolatedChromeArgs(profileDir, { windowSize: '390,844' });
  assert.ok(args.includes('--headless=new'));
  assert.ok(args.includes(`--user-data-dir=${profileDir}`));
  assert.ok(args.includes('--disable-extensions'));
  assert.ok(args.includes('--no-proxy-server'));
  assert.ok(args.includes('--remote-debugging-port=0'));
  assert.ok(args.includes('--window-size=390,844'));
  assert.ok(args.includes('--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost'));
  assert.ok(!args.some(arg => /Enable-unsafe-extension-debugging/i.test(arg)));
  assert.equal(args.filter(arg => arg === '--headless=new').length, 1);
  assert.equal(args[args.length - 1], 'about:blank');
});

test('auditRequests detects header/body/client/host leaks and missing required paths', () => {
  const plan = makePlan();
  const clean = auditRequests(syntheticPassingRequests(), plan);
  assert.equal(clean.failedCount, 0, JSON.stringify(clean.assertions.filter(item => !item.passed)));
  assert.equal(clean.hostViolations, 0);
  assert.equal(clean.laneHeaderLeaks, 0);
  assert.equal(clean.clientHeaderLeaks, 0);
  assert.equal(clean.bodyLaneMismatches, 0);
  assert.equal(clean.crossClientLeaks, 0);
  assert.deepEqual(clean.missingRequiredPaths, []);
  assert.deepEqual(clean.unexpectedPaths, []);
  assert.equal(clean.ignoredFaviconCount, 1);
  assert.equal(clean.pathCounts['/api/state'], 2);
  assert.equal(clean.pathCounts['/api/event'], 1);

  const laneLeak = auditRequests([
    makeRequest({ seq: 1, path: '/api/state', headerLane: 'lane-b', query: { client: 'client-a', lane: 'lane-a' } }),
  ], plan);
  assert.ok(laneLeak.laneHeaderLeaks >= 1);
  assert.ok(laneLeak.failedCount >= 1);

  const bodyLeak = auditRequests([
    makeRequest({
      seq: 2,
      method: 'POST',
      path: '/api/event',
      headerClientId: 'client-a',
      headerLane: 'lane-b',
      query: {},
      body: { eventId: 'client-a-evt-1', clientId: 'client-a', lane: 'lane-a', action: 'primary' },
    }),
  ], plan);
  assert.ok(bodyLeak.bodyLaneMismatches >= 1);
  assert.ok(bodyLeak.laneHeaderLeaks >= 1);

  const clientLeak = auditRequests([
    makeRequest({
      seq: 3,
      path: '/api/state',
      headerClientId: 'client-b',
      headerLane: 'lane-a',
      query: { client: 'client-a', lane: 'lane-a' },
    }),
  ], plan);
  assert.ok(clientLeak.clientHeaderLeaks >= 1);
  assert.ok(clientLeak.crossClientLeaks >= 1);

  const foreignEventId = auditRequests([
    makeRequest({
      seq: 4,
      method: 'POST',
      path: '/api/event',
      headerClientId: 'client-a',
      headerLane: 'lane-a',
      query: {},
      body: { eventId: 'client-b-evt-9', clientId: 'client-a', lane: 'lane-a', action: 'primary' },
    }),
  ], plan);
  assert.ok(foreignEventId.crossClientLeaks >= 1);

  const hostLeak = auditRequests([
    makeRequest({ seq: 5, host: 'example.com' }),
    makeRequest({ seq: 6, path: '/unknown' }),
  ], { ...plan, requiredPaths: ['/api/event', '/api/stream'] });
  assert.equal(hostLeak.hostViolations, 1);
  assert.equal(hostLeak.unexpectedPaths.length, 1);
  assert.deepEqual(hostLeak.missingRequiredPaths, ['/api/event', '/api/stream']);
});

test('validateSummary accepts a consistent passing summary and rejects residuals or mismatches', () => {
  const valid = makeValidSummary();
  assert.equal(validateSummary(valid), true);
  assert.equal(computeExitCode(valid), 0);

  const failedInvariant = makeValidSummary({ failId: INVARIANT_CATALOG[0].id });
  assert.equal(validateSummary(failedInvariant), true);
  assert.equal(computeExitCode(failedInvariant), 1);

  const mutations = [
    ['schema', summary => { summary.schema = 'wrong'; }, 'INVALID_SCHEMA'],
    ['version', summary => { summary.version = 999; }, 'INVALID_SCHEMA'],
    ['ok/passed mismatch', summary => { summary.ok = false; }, 'PASSED_MISMATCH'],
    ['missing invariant', summary => { summary.invariants.pop(); summary.cases = buildCasesFromInvariants(summary.invariants); }, null],
    ['duplicate invariant', summary => { summary.invariants[1] = { ...summary.invariants[0] }; }, 'DUPLICATE_INVARIANT'],
    ['failed without error', summary => { summary.invariants[0].passed = false; }, 'INVALID_INVARIANT'],
    ['lane leak while passed', summary => {
      summary.summary.laneHeaderLeaks = 1;
      summary.summary.crossTalkTotal = 1;
      summary.network.requestAudit.laneHeaderLeaks = 1;
      summary.network.requestAudit.failed = 1;
      summary.network.requestAudit.passed = summary.network.requestAudit.total - 1;
    }, 'NONZERO_RESIDUAL'],
    ['residual process while passed', summary => {
      summary.cleanup.profiles[0].residualProcesses = 2;
      summary.cleanup.residualChromeProcesses = 2;
      summary.summary.residualChromeProcesses = 2;
    }, 'NONZERO_RESIDUAL'],
    ['profile dir not removed while passed', summary => {
      summary.cleanup.profiles[1].dirRemoved = false;
      summary.cleanup.tempDirsRemoved = false;
      summary.summary.tempDirsRemoved = false;
    }, 'NONZERO_RESIDUAL'],
    ['non-loopback network while passed', summary => {
      summary.summary.nonLoopbackRequests = 1;
      summary.network.nonLoopbackRequests = 1;
    }, 'NONZERO_RESIDUAL'],
    ['host violation mismatch', summary => {
      summary.summary.hostViolations = 2;
      summary.summary.loopbackRequests = 38;
    }, 'COUNT_MISMATCH'],
    ['audit failure count mismatch', summary => {
      summary.summary.requestAuditFailed = 2;
    }, 'COUNT_MISMATCH'],
    ['real extension loaded while passed', summary => {
      summary.config.realExtensionLoaded = true;
    }, 'NONZERO_RESIDUAL'],
    ['timeout evidence missing while passed', summary => {
      summary.summary.timeoutResponsesObserved = 0;
      summary.summary.timeoutRecovered = 0;
    }, 'NONZERO_RESIDUAL'],
    ['browser errors while passed', summary => {
      summary.summary.pageErrors = 1;
    }, 'NONZERO_RESIDUAL'],
    ['samples incomplete while passed', summary => {
      summary.summary.samplesCompleted = 0;
    }, 'NONZERO_RESIDUAL'],
    ['samples count mismatch', summary => {
      summary.config.samples = 2;
    }, 'COUNT_MISMATCH'],
  ];

  for (const [name, mutate, expectedCode] of mutations) {
    const summary = makeValidSummary();
    mutate(summary);
    if (expectedCode === null) {
      expectError(() => validateSummary(summary), 'MISSING_INVARIANT');
    } else {
      expectError(() => validateSummary(summary), expectedCode);
    }
    assert.ok(name.length > 0);
  }
});

test('lane fixture server serves loopback pages, records timeout/mismatch, dedupes events and replays streams', async () => {
  const fixture = createLaneFixtureServer({ timeoutClients: ['client-b'], timeoutDelayMs: 1200 });
  const controllers = [];
  let readerA = null;
  let readerB = null;
  let readerReplay = null;
  try {
    const { port, baseUrl } = await fixture.listen(0, '127.0.0.1');
    assert.ok(port > 0);
    assert.equal(new URL(baseUrl).hostname, '127.0.0.1');

    const pageRes = await fetch(`${baseUrl}/?client=client-a&lane=lane-a`);
    assert.equal(pageRes.status, 200);
    const html = await pageRes.text();
    assert.match(html, /__LANE_CONFIG__/);
    assert.match(html, /client-a/);
    assert.doesNotMatch(html, /client-b/);
    assert.match(html, /viewport/);
    assert.match(html, /__aapRefresh/);

    const stateA = await fetch(`${baseUrl}/api/state?client=client-a&lane=lane-a`, {
      headers: { 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
    });
    assert.equal(stateA.status, 200);
    const stateAJson = await stateA.json();
    assert.equal(stateAJson.clientId, 'client-a');
    assert.equal(stateAJson.lane, 'lane-a');
    assert.ok(Array.isArray(stateAJson.items) && stateAJson.items.length >= 2);

    const mismatch = await fetch(`${baseUrl}/api/state?client=client-a&lane=lane-a`, {
      headers: { 'x-client-id': 'client-a', 'x-lane-profile': 'lane-b' },
    });
    assert.equal(mismatch.status, 409);
    assert.equal((await mismatch.json()).error.code, 'CROSS_LANE_MISMATCH');
    assert.ok(fixture.state.mismatches.length >= 1);

    const abort = new AbortController();
    const timer = setTimeout(() => abort.abort(), 200);
    const timeoutStart = Date.now();
    await assert.rejects(() => fetch(`${baseUrl}/api/state?client=client-b&lane=lane-b`, {
      headers: { 'x-client-id': 'client-b', 'x-lane-profile': 'lane-b' },
      signal: abort.signal,
    }));
    clearTimeout(timer);
    assert.ok(Date.now() - timeoutStart < 1000, 'client-b timeout simulation must abort well before 1200ms');
    await new Promise(resolve => setTimeout(resolve, 150));
    const timeoutEntry = fixture.state.requests.find(item => item.path === '/api/state' && item.clientId === 'client-b');
    assert.ok(timeoutEntry, 'timeout request should be logged');
    assert.equal(timeoutEntry.timedOut, true);
    assert.equal(timeoutEntry.outcome, 'aborted');

    fixture.setTimeoutForClient('client-b', false);
    const retryB = await fetch(`${baseUrl}/api/state?client=client-b&lane=lane-b`, {
      headers: { 'x-client-id': 'client-b', 'x-lane-profile': 'lane-b' },
    });
    assert.equal(retryB.status, 200);
    const retryBJson = await retryB.json();
    assert.equal(retryBJson.clientId, 'client-b');
    assert.equal(retryBJson.lane, 'lane-b');

    const eventOne = { eventId: 'client-a-evt-1', clientId: 'client-a', lane: 'lane-a', action: 'primary' };
    const postOne = await fetch(`${baseUrl}/api/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
      body: JSON.stringify(eventOne),
    });
    assert.equal(postOne.status, 200);
    const postOneJson = await postOne.json();
    assert.equal(postOneJson.deduped, false);
    assert.equal(postOneJson.seq, 1);

    const postDuplicate = await fetch(`${baseUrl}/api/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
      body: JSON.stringify(eventOne),
    });
    assert.equal(postDuplicate.status, 200);
    const postDuplicateJson = await postDuplicate.json();
    assert.equal(postDuplicateJson.deduped, true);
    assert.equal(postDuplicateJson.seq, 1);
    assert.equal(fixture.state.events.filter(item => item.eventId === eventOne.eventId).length, 1);

    const badBody = await fetch(`${baseUrl}/api/event`, {
      method: 'POST',
      headers: { 'content-type': 'application/json', 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
      body: JSON.stringify({ ...eventOne, eventId: 'client-a-evt-2', lane: 'lane-b' }),
    });
    assert.equal(badBody.status, 409);
    assert.equal((await badBody.json()).error.code, 'CROSS_LANE_MISMATCH');

    const acA = new AbortController();
    controllers.push(acA);
    const streamA = await fetch(`${baseUrl}/api/stream?client=client-a&since=0`, {
      headers: { 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
      signal: acA.signal,
    });
    assert.equal(streamA.status, 200);
    assert.match(streamA.headers.get('content-type') || '', /text\/event-stream/);
    readerA = streamA.body.getReader();
    const decoder = new TextDecoder();
    let bufferA = '';
    const readA = async predicate => {
      const deadline = Date.now() + 3000;
      while (!predicate(bufferA)) {
        if (Date.now() > deadline) throw new Error(`stream A read timeout; buffer=${bufferA}`);
        const { value, done } = await readerA.read();
        if (done) break;
        bufferA += decoder.decode(value, { stream: true });
      }
      assert.ok(predicate(bufferA), `stream A did not contain expected data; buffer=${bufferA}`);
    };
    await readA(text => text.includes('client-a-evt-1'));
    const pushed = fixture.pushServerEvent('client-a', 'lane-a', 'server-injected');
    await readA(text => text.includes(pushed.eventId));
    assert.equal(pushed.clientId, 'client-a');
    assert.equal(pushed.lane, 'lane-a');

    const acB = new AbortController();
    controllers.push(acB);
    const streamB = await fetch(`${baseUrl}/api/stream?client=client-b&since=0`, {
      headers: { 'x-client-id': 'client-b', 'x-lane-profile': 'lane-b' },
      signal: acB.signal,
    });
    assert.equal(streamB.status, 200);
    readerB = streamB.body.getReader();
    let bufferB = '';
    const readB = async predicate => {
      const deadline = Date.now() + 3000;
      while (!predicate(bufferB)) {
        if (Date.now() > deadline) throw new Error(`stream B read timeout; buffer=${bufferB}`);
        const { value, done } = await readerB.read();
        if (done) break;
        bufferB += decoder.decode(value, { stream: true });
      }
      assert.ok(predicate(bufferB), `stream B did not contain expected data; buffer=${bufferB}`);
    };

    const dropped = fixture.dropStreams('client-a');
    assert.ok(dropped >= 1);
    let doneA = false;
    for (let i = 0; i < 8 && !doneA; i += 1) {
      const { done } = await readerA.read();
      doneA = done;
    }
    assert.equal(doneA, true, 'client-a stream should close after dropStreams');

    const pushedB = fixture.pushServerEvent('client-b', 'lane-b', 'b-live');
    await readB(text => text.includes(pushedB.eventId));
    assert.ok(!bufferB.includes('client-a-evt-1'));

    const missed = fixture.pushServerEvent('client-a', 'lane-a', 'after-drop');
    const acReplay = new AbortController();
    controllers.push(acReplay);
    const replay = await fetch(`${baseUrl}/api/stream?client=client-a&since=${pushed.seq}`, {
      headers: { 'x-client-id': 'client-a', 'x-lane-profile': 'lane-a' },
      signal: acReplay.signal,
    });
    assert.equal(replay.status, 200);
    readerReplay = replay.body.getReader();
    let bufferReplay = '';
    const deadline = Date.now() + 3000;
    while (!bufferReplay.includes(missed.eventId)) {
      if (Date.now() > deadline) throw new Error(`replay stream timeout; buffer=${bufferReplay}`);
      const { value, done } = await readerReplay.read();
      if (done) break;
      bufferReplay += decoder.decode(value, { stream: true });
    }
    assert.ok(bufferReplay.includes(missed.eventId));
    assert.ok(!bufferReplay.includes('client-a-evt-1'), 'since cursor must not replay older events');

    const audit = auditRequests(fixture.state.requests, makePlan(port));
    assert.equal(audit.unexpectedPaths.length, 0, JSON.stringify(audit.unexpectedPaths));
    assert.equal(audit.missingRequiredPaths.length, 0, JSON.stringify(audit.missingRequiredPaths));
  } finally {
    for (const controller of controllers) {
      try { controller.abort(); } catch {}
    }
    for (const reader of [readerA, readerB, readerReplay]) {
      try { await reader?.cancel(); } catch {}
    }
    await fixture.close();
  }
});

test('fixture server listen failure is explicit and cleans up without spawning browser', async () => {
  const blocker = net.createServer();
  await new Promise((resolve, reject) => {
    blocker.once('error', reject);
    blocker.listen(0, '127.0.0.1', resolve);
  });
  const occupied = blocker.address().port;
  try {
    const fixture = createLaneFixtureServer();
    await assert.rejects(
      () => fixture.listen(occupied, '127.0.0.1'),
      error => error instanceof E2EValidationError && error.code === 'LISTEN_FAILED' && /EADDRINUSE|正在使用|监听失败/.test(error.message),
    );
    await fixture.close();
  } finally {
    await new Promise(resolve => blocker.close(resolve));
  }
});

test('script imports only node builtins and repo zero-dependency modules', async () => {
  const source = await readFile(SCRIPT_PATH, 'utf8');
  const specifiers = [...source.matchAll(/from\s+['"]([^'"]+)['"]/g)].map(match => match[1]);
  assert.ok(specifiers.length > 0);
  for (const specifier of specifiers) {
    assert.ok(specifier.startsWith('node:') || specifier.startsWith('.'), `unexpected third-party import: ${specifier}`);
  }
});

test('CLI help/invalid args/missing browser/occupied port have real non-fake-green exit codes', async () => {
  const help = spawnSync(process.execPath, [SCRIPT_PATH, '--help'], { encoding: 'utf8', windowsHide: true });
  assert.equal(help.status, 0);
  assert.match(help.stdout, /用法/);
  assert.match(help.stdout, /退出码/);

  const invalid = spawnSync(process.execPath, [SCRIPT_PATH, '--bogus'], { encoding: 'utf8', windowsHide: true });
  assert.equal(invalid.status, 2);
  assert.match(invalid.stderr, /INVALID_ARGS/);
  assert.match(invalid.stderr, /用法/);

  const missing = spawnSync(process.execPath, [SCRIPT_PATH, '--browser', path.join(os.tmpdir(), 'aap-no-such-chrome-binary.exe')], {
    encoding: 'utf8',
    windowsHide: true,
  });
  assert.equal(missing.status, 1);
  assert.match(missing.stderr, /CHROME_NOT_FOUND/);
  assert.doesNotMatch(missing.stdout, /"passed":true/);

  const tempDir = await mkdtemp(path.join(os.tmpdir(), 'aap-mlane-cli-'));
  const blocker = net.createServer();
  try {
    await new Promise((resolve, reject) => {
      blocker.once('error', reject);
      blocker.listen(0, '127.0.0.1', resolve);
    });
    const occupied = blocker.address().port;
    const outFile = path.join(tempDir, 'occupied.json');
    const occupiedRun = spawnSync(
      process.execPath,
      [SCRIPT_PATH, '--browser', process.execPath, '--port', String(occupied), '--out', outFile, '--json'],
      { encoding: 'utf8', windowsHide: true, timeout: 20000 },
    );
    assert.equal(occupiedRun.status, 1, `stdout=${occupiedRun.stdout} stderr=${occupiedRun.stderr}`);
    assert.equal(existsSync(outFile), true);
    const failure = JSON.parse(await readFile(outFile, 'utf8'));
    assert.equal(failure.ok, false);
    assert.equal(failure.passed, false);
    assert.equal(failure.error.code, 'LISTEN_FAILED');
    assert.match(failure.error.message, /EADDRINUSE|正在使用|监听失败/);
  } finally {
    await new Promise(resolve => blocker.close(resolve));
    await rm(tempDir, { recursive: true, force: true });
  }
});
