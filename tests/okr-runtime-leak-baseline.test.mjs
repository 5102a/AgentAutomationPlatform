import test from 'node:test';
import assert from 'node:assert/strict';
import { spawnSync } from 'node:child_process';
import { existsSync, mkdtempSync, readFileSync, rmSync, writeFileSync } from 'node:fs';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';

import {
  ALLOWED_TRIGGERS,
  ENTRY_KEYS,
  GAPS,
  INJECT_LEAK_KINDS,
  LEAK_KEYS,
  LIMITATIONS,
  REQUIRED_MODULES,
  REQUIRED_TRIGGERS,
  RESOURCE_CLASSES,
  SCENARIOS,
  SCHEMA_VERSION,
  TASK_ID,
  TEMP_ROOT_PREFIX,
  TITLE,
  UsageError,
  parseArgs,
  sumLeaks,
  validateBaselineDocument,
  waitForResidualProcessesSettled,
  zeroLeaks,
} from '../scripts/okr-runtime-leak-baseline.mjs';

const TEST_DIR = path.dirname(fileURLToPath(import.meta.url));
const REPO_ROOT = path.resolve(TEST_DIR, '..');
const SCRIPT_PATH = path.join(REPO_ROOT, 'scripts', 'okr-runtime-leak-baseline.mjs');

function makeTempDir(prefix) {
  return mkdtempSync(path.join(tmpdir(), prefix));
}

function makeValidDocument() {
  const scenarios = SCENARIOS.map(def => ({
    id: def.id,
    entry: def.entry,
    triggers: [...def.triggers],
    title: def.title,
    passed: true,
    error: null,
    checks: [{ label: 'synthetic fixture check', ok: true }],
    leaks: zeroLeaks(),
  }));
  const byEntry = { sdk: 0, live: 0, remote: 0, shared: 0 };
  const byTrigger = Object.fromEntries(ALLOWED_TRIGGERS.map(trigger => [trigger, 0]));
  for (const scenario of scenarios) {
    byEntry[scenario.entry] += 1;
    for (const trigger of scenario.triggers) byTrigger[trigger] += 1;
  }
  return {
    schemaVersion: SCHEMA_VERSION,
    taskId: TASK_ID,
    title: TITLE,
    generatedAt: '2026-12-21T00:00:00.000Z',
    commit: 'a'.repeat(40),
    commitInfo: { sha: 'a'.repeat(40), branch: '5102a/fixture', dirty: false, exitCode: 0, error: null },
    node: process.version,
    platform: process.platform,
    arch: process.arch,
    environment: {
      syntheticOnly: true,
      hostSafe01: true,
      externalNetworkRequests: 0,
      realProcessTreeTouched: false,
      realDesktopUsed: false,
      realBrowserUsed: false,
      realModelUsed: false,
      realUserSessionTouched: false,
      realDataDirTouched: false,
      realDeviceUsed: false,
      usesRealRepoModules: true,
      modules: [...REQUIRED_MODULES],
      tempRootPrefix: TEMP_ROOT_PREFIX,
    },
    entries: [...ENTRY_KEYS],
    resourceClasses: RESOURCE_CLASSES.map(item => ({ ...item })),
    scenarios,
    summary: {
      scenarios: scenarios.length,
      passed: scenarios.length,
      failed: 0,
      byEntry,
      byTrigger,
    },
    leaks: { ...zeroLeaks(), total: 0 },
    globalLeaks: zeroLeaks(),
    leakDetails: [],
    cleanup: { ok: true, tempRootAbsent: true, residue: [], errors: [] },
    residualProcesses: 0,
    residualProcessNames: [],
    residualProcessSettled: true,
    residualProcessWaitMs: 25,
    residualProcessSamples: 2,
    setupErrors: [],
    injectedLeaks: [],
    definitions: {
      scope: 'offline synthetic runtime resource cleanup',
      childProcesses: 'synthetic helper child processes exit after cancel/timeout/abnormal exit/close',
      leases: 'temporary cross-process leases contain no .lease.json after release or stale reclaim',
      tempDirs: 'per-scenario temp dirs and synthetic gc orphans are removed',
      walHandles: 'state-kernel temp DB leaves no -wal/-shm after close and dir removal succeeds',
      abnormal_exit: 'simulated abnormal exit or close leaves zero residual resources',
      cancel: 'cancel of in-flight work releases leases and terminates children',
      disconnect: 'remote session disconnect stops dispatch and releases leases',
      timeout: 'lease contention timeout and helper timeout release or poison resources',
    },
    gate: { ok: true, exitCode: 0, failures: [] },
    limitations: [...LIMITATIONS],
    gaps: [...GAPS],
  };
}

function assertUsageError(fn, pattern) {
  assert.throws(fn, err => {
    assert.equal(err instanceof UsageError, true);
    assert.equal(err.exitCode, 2);
    if (pattern) assert.match(String(err.message), pattern);
    return true;
  });
}

function runCli(args, env = process.env) {
  return spawnSync(process.execPath, [SCRIPT_PATH, ...args], {
    cwd: REPO_ROOT,
    encoding: 'utf8',
    windowsHide: true,
    timeout: 120_000,
    env,
  });
}

test('exports declare the offline runtime leak schema, entries, resource classes, triggers and honest gaps', () => {
  assert.equal(SCHEMA_VERSION, 1);
  assert.equal(TASK_ID, 'AAP-OKR-RUNTIME-LEAK-01');
  assert.equal(typeof TITLE, 'string');
  assert.ok(TITLE.length > 0);
  assert.deepEqual([...ENTRY_KEYS], ['sdk', 'live', 'remote']);
  assert.deepEqual(RESOURCE_CLASSES.map(item => item.key), [...LEAK_KEYS]);
  assert.deepEqual([...LEAK_KEYS].sort(), ['childProcesses', 'leases', 'tempDirs', 'walHandles']);
  for (const kind of ['child', 'lease', 'tempdir', 'wal']) {
    assert.ok(INJECT_LEAK_KINDS.includes(kind), `missing inject leak kind ${kind}`);
  }
  const ids = SCENARIOS.map(item => item.id);
  assert.equal(new Set(ids).size, ids.length, 'scenario ids must be unique');
  for (const entry of ENTRY_KEYS) {
    assert.ok(SCENARIOS.some(item => item.entry === entry), `missing scenario entry ${entry}`);
  }
  for (const trigger of REQUIRED_TRIGGERS) {
    assert.ok(SCENARIOS.some(item => item.triggers.includes(trigger)), `missing trigger coverage ${trigger}`);
  }
  for (const scenario of SCENARIOS) {
    assert.equal(typeof scenario.title, 'string');
    assert.ok(scenario.title.length > 0);
    assert.ok(scenario.triggers.length > 0);
    for (const trigger of scenario.triggers) {
      assert.ok(ALLOWED_TRIGGERS.includes(trigger), `unknown trigger ${trigger}`);
    }
  }
  assert.ok(REQUIRED_MODULES.some(item => item === 'sdk/index.mjs'));
  assert.ok(REQUIRED_MODULES.some(item => item === 'mcp/shared/cross-process-lease.mjs'));
  assert.ok(REQUIRED_MODULES.some(item => item === 'mcp/shared/state-kernel.mjs'));
  assert.ok(REQUIRED_MODULES.some(item => item === 'mcp/computer_use/helper-client.mjs'));
  assert.ok(REQUIRED_MODULES.some(item => item === 'mcp/shared/live-control.mjs'));
  assert.ok(REQUIRED_MODULES.some(item => item === 'examples/remote-adapter/sdk-driver.mjs'));
  assert.ok(LIMITATIONS.length > 0);
  assert.ok(LIMITATIONS.some(item => /item 115|60m|60\s*分钟/i.test(item)));
  assert.ok(LIMITATIONS.some(item => /synthetic|合成|HOST-SAFE/i.test(item)));
  assert.ok(GAPS.length > 0);
  assert.ok(GAPS.some(item => /real|真实|uncovered|未覆盖/i.test(item)));

  assert.deepEqual(zeroLeaks(), {
    childProcesses: 0,
    leases: 0,
    tempDirs: 0,
    walHandles: 0,
  });
  const summed = sumLeaks([
    zeroLeaks(),
    { childProcesses: 1, leases: 2, tempDirs: 0, walHandles: 3 },
  ]);
  assert.deepEqual(summed, { childProcesses: 1, leases: 2, tempDirs: 0, walHandles: 3 });
});

test('parseArgs accepts external --out, --analyze, --help and --inject-leak, and rejects malformed usage', () => {
  const outDir = makeTempDir('aap-runtime-leak-args-');
  try {
    const outPath = path.join(outDir, 'evidence.json');
    const parsed = parseArgs(['--out', outPath]);
    assert.equal(parsed.help, false);
    assert.equal(parsed.outPath, path.resolve(outPath));
    assert.equal(parsed.analyzePath, null);
    assert.equal(parsed.injectLeak, null);

    const equalsForm = parseArgs([`--out=${outPath}`, '--inject-leak=child']);
    assert.equal(equalsForm.outPath, path.resolve(outPath));
    assert.equal(equalsForm.injectLeak, 'child');

    for (const kind of INJECT_LEAK_KINDS) {
      assert.equal(parseArgs(['--out', outPath, '--inject-leak', kind]).injectLeak, kind);
    }

    const analyze = parseArgs(['--analyze', outPath]);
    assert.equal(analyze.analyzePath, path.resolve(outPath));
    assert.equal(analyze.outPath, null);
    assert.equal(parseArgs(['--help']).help, true);

    assertUsageError(() => parseArgs([]), /--out/);
    assertUsageError(() => parseArgs(['--out']), /requires a value/i);
    assertUsageError(() => parseArgs(['--out', outPath, '--unknown']), /unknown/i);
    assertUsageError(() => parseArgs(['--out', outPath, '--inject-leak', 'nope']), /inject-leak/i);
    assertUsageError(() => parseArgs(['--out', outPath, '--inject-leak']), /requires a value/i);
    assertUsageError(() => parseArgs(['--out', path.join(REPO_ROOT, 'docs', 'okr', 'forbidden.json')]), /outside/i);
    assertUsageError(() => parseArgs(['--out', outPath, '--analyze', outPath]), /cannot be combined/i);
    assertUsageError(() => parseArgs(['--analyze']), /requires a value/i);
    assertUsageError(() => parseArgs(['--analyze', outPath, '--inject-leak', 'child']), /cannot be combined/i);
  } finally {
    rmSync(outDir, { recursive: true, force: true });
  }
});

test('validateBaselineDocument accepts a complete fixture and rejects malformed, missing or tampered documents', () => {
  const valid = makeValidDocument();
  const ok = validateBaselineDocument(valid);
  assert.equal(ok.ok, true, JSON.stringify(ok.failures));
  assert.deepEqual(ok.failures, []);

  const mutations = [
    ['schema version', doc => { doc.schemaVersion = 2; }],
    ['wrong task id', doc => { doc.taskId = 'OTHER'; }],
    ['missing title', doc => { delete doc.title; }],
    ['invalid generatedAt', doc => { doc.generatedAt = 'not-a-date'; }],
    ['short commit', doc => { doc.commit = 'abc123'; doc.commitInfo.sha = 'abc123'; }],
    ['commit mismatch', doc => { doc.commitInfo.sha = 'b'.repeat(40); }],
    ['dirty commitInfo', doc => { doc.commitInfo.dirty = true; }],
    ['missing commitInfo dirty', doc => { delete doc.commitInfo.dirty; }],
    ['git failure recorded', doc => { doc.commitInfo.exitCode = 1; doc.commitInfo.error = 'git failed'; }],
    ['missing node', doc => { doc.node = ''; }],
    ['missing platform', doc => { delete doc.platform; }],
    ['synthetic disabled', doc => { doc.environment.syntheticOnly = false; }],
    ['host safe disabled', doc => { doc.environment.hostSafe01 = false; }],
    ['external network recorded', doc => { doc.environment.externalNetworkRequests = 1; }],
    ['real process tree touched', doc => { doc.environment.realProcessTreeTouched = true; }],
    ['real desktop used', doc => { doc.environment.realDesktopUsed = true; }],
    ['real browser used', doc => { doc.environment.realBrowserUsed = true; }],
    ['real model used', doc => { doc.environment.realModelUsed = true; }],
    ['real user session touched', doc => { doc.environment.realUserSessionTouched = true; }],
    ['real data dir touched', doc => { doc.environment.realDataDirTouched = true; }],
    ['real device used', doc => { doc.environment.realDeviceUsed = true; }],
    ['real repo modules disabled', doc => { doc.environment.usesRealRepoModules = false; }],
    ['missing module entry', doc => { doc.environment.modules = doc.environment.modules.filter(item => item !== 'sdk/index.mjs'); }],
    ['wrong temp root prefix', doc => { doc.environment.tempRootPrefix = 'other-'; }],
    ['missing remote entry', doc => { doc.entries = ['sdk', 'live']; }],
    ['missing resource class', doc => { doc.resourceClasses = doc.resourceClasses.filter(item => item.key !== 'leases'); }],
    ['missing scenario', doc => { doc.scenarios = doc.scenarios.filter(item => item.id !== 'sdk.cancel_inflight'); }],
    ['duplicate scenario', doc => { doc.scenarios.push(structuredClone(doc.scenarios[0])); }],
    ['reversed scenario order', doc => { doc.scenarios.reverse(); }],
    ['scenarios swapped order', doc => {
      const first = doc.scenarios[0];
      doc.scenarios[0] = doc.scenarios[1];
      doc.scenarios[1] = first;
    }],
    ['extra scenario with synced summary', doc => {
      doc.scenarios.push({
        id: 'extra.fake',
        entry: 'shared',
        triggers: ['normal'],
        title: 'fake',
        passed: true,
        error: null,
        checks: [{ label: 'fake check', ok: true }],
        leaks: zeroLeaks(),
      });
      doc.summary.scenarios += 1;
      doc.summary.passed += 1;
      doc.summary.byEntry.shared += 1;
      doc.summary.byTrigger.normal += 1;
    }],
    ['swapped scenario entry with synced summary', doc => {
      const first = doc.scenarios.find(item => item.id === 'sdk.cancel_inflight');
      const second = doc.scenarios.find(item => item.id === 'live.cancel_pending');
      const entry = first.entry;
      first.entry = second.entry;
      second.entry = entry;
    }],
    ['swapped scenario triggers with synced summary', doc => {
      const first = doc.scenarios.find(item => item.id === 'remote.disconnect_revoke_cleanup');
      const second = doc.scenarios.find(item => item.id === 'live.cancel_pending');
      const triggers = first.triggers;
      first.triggers = second.triggers;
      second.triggers = triggers;
    }],
    ['scenario title tampered', doc => { doc.scenarios[0].title = 'forged title'; }],
    ['scenario passed false', doc => { doc.scenarios[0].passed = false; }],
    ['scenario error set', doc => { doc.scenarios[0].error = 'boom'; }],
    ['scenario checks empty', doc => { doc.scenarios[0].checks = []; }],
    ['scenario check failed', doc => { doc.scenarios[0].checks[0].ok = false; }],
    ['scenario unknown trigger', doc => { doc.scenarios[0].triggers = ['mystery']; }],
    ['scenario empty triggers', doc => { doc.scenarios[0].triggers = []; }],
    ['scenario missing leak key', doc => { delete doc.scenarios[0].leaks.walHandles; }],
    ['scenario negative leak', doc => { doc.scenarios[0].leaks.leases = -1; }],
    ['scenario non-integer leak', doc => { doc.scenarios[0].leaks.tempDirs = 0.5; }],
    ['scenario non-finite leak', doc => { doc.scenarios[0].leaks.childProcesses = null; }],
    ['scenario leak not summed into totals', doc => { doc.scenarios[0].leaks.leases = 1; }],
    ['global leak missing key', doc => { delete doc.globalLeaks.walHandles; }],
    ['global leak non-zero', doc => {
      doc.globalLeaks.leases = 1;
      doc.leaks.leases = 1;
      doc.leaks.total = 1;
      doc.leakDetails = [{ scenario: 'global', kind: 'leases', detail: 'residue' }];
    }],
    ['leaks total mismatch', doc => { doc.leaks.total = 1; }],
    ['leaks non-zero without details', doc => { doc.leaks.leases = 1; }],
    ['leakDetails non-empty on clean document', doc => { doc.leakDetails = [{ scenario: 'x', kind: 'leases', detail: 'x' }]; }],
    ['summary scenario mismatch', doc => { doc.summary.scenarios = doc.summary.scenarios - 1; }],
    ['summary passed mismatch', doc => { doc.summary.passed = doc.summary.passed - 1; doc.summary.failed = 1; }],
    ['summary byEntry mismatch', doc => { doc.summary.byEntry.sdk = 0; }],
    ['summary byTrigger mismatch', doc => { doc.summary.byTrigger.cancel = 0; }],
    ['missing disconnect trigger coverage', doc => {
      for (const scenario of doc.scenarios) scenario.triggers = scenario.triggers.filter(item => item !== 'disconnect');
      doc.summary.byTrigger.disconnect = 0;
    }],
    ['cleanup ok false', doc => { doc.cleanup.ok = false; }],
    ['cleanup tempRootAbsent false', doc => { doc.cleanup.tempRootAbsent = false; }],
    ['cleanup residue non-empty', doc => { doc.cleanup.residue = ['leftover']; }],
    ['cleanup errors non-empty', doc => { doc.cleanup.errors = [{ phase: 'rm', message: 'busy' }]; }],
    ['residual process count', doc => { doc.residualProcesses = 1; }],
    ['residual process names', doc => { doc.residualProcessNames = ['ChildProcess']; }],
    ['residual process not settled', doc => { doc.residualProcessSettled = false; }],
    ['residual wait negative', doc => { doc.residualProcessWaitMs = -1; }],
    ['residual samples zero', doc => { doc.residualProcessSamples = 0; }],
    ['residual samples one', doc => { doc.residualProcessSamples = 1; }],
    ['non-array setupErrors', doc => { doc.setupErrors = 'boom'; }],
    ['non-empty setupErrors', doc => { doc.setupErrors = ['boom']; }],
    ['injected leaks present', doc => { doc.injectedLeaks = ['child']; }],
    ['gate failed', doc => { doc.gate = { ok: false, exitCode: 1, failures: ['boom'] }; }],
    ['missing definitions field', doc => { delete doc.definitions.leases; }],
    ['empty limitations', doc => { doc.limitations = []; }],
    ['missing item 115 boundary', doc => { doc.limitations = ['synthetic only']; }],
    ['empty gaps', doc => { doc.gaps = []; }],
  ];
  for (const [label, mutate] of mutations) {
    const doc = structuredClone(valid);
    mutate(doc);
    const result = validateBaselineDocument(doc);
    assert.equal(result.ok, false, `mutation "${label}" unexpectedly passed validation`);
    assert.ok(result.failures.length > 0, `mutation "${label}" produced no failure reason`);
  }
});

test('CLI fails closed with exit code 2 on bad arguments and non-zero on malformed or missing analyze input', () => {
  const dir = makeTempDir('aap-runtime-leak-neg-');
  try {
    const outPath = path.join(dir, 'out.json');
    const badArgs = [
      [],
      ['--out'],
      ['--out', outPath, '--unknown'],
      ['--out', outPath, '--inject-leak', 'nope'],
      ['--out', path.join(REPO_ROOT, 'docs', 'okr', 'forbidden-evidence.json')],
      ['--out', outPath, '--analyze', outPath],
      ['--analyze'],
      ['--analyze', outPath, '--inject-leak', 'child'],
    ];
    for (const args of badArgs) {
      const result = runCli(args);
      assert.equal(result.status, 2, `args ${JSON.stringify(args)} stdout=${result.stdout} stderr=${result.stderr}`);
      assert.equal(existsSync(outPath), false);
    }
    const help = runCli(['--help']);
    assert.equal(help.status, 0, help.stderr);
    assert.match(help.stdout, /--inject-leak/);

    const missing = runCli(['--analyze', path.join(dir, 'missing.json')]);
    assert.notEqual(missing.status, 0);

    const malformedPath = path.join(dir, 'malformed.json');
    writeFileSync(malformedPath, '{not-json', 'utf8');
    const malformed = runCli(['--analyze', malformedPath]);
    assert.notEqual(malformed.status, 0);

    const missingScenarioPath = path.join(dir, 'missing-scenario.json');
    const missingScenario = makeValidDocument();
    missingScenario.scenarios = missingScenario.scenarios.filter(item => item.id !== 'live.cancel_pending');
    writeFileSync(missingScenarioPath, JSON.stringify(missingScenario), 'utf8');
    const rejected = runCli(['--analyze', missingScenarioPath]);
    assert.notEqual(rejected.status, 0);
    assert.match(`${rejected.stdout}\n${rejected.stderr}`, /live\.cancel_pending|scenario/i);

    const tamperedDocuments = {
      'extra-scenario.json': doc => {
        doc.scenarios.push({
          id: 'extra.fake',
          entry: 'shared',
          triggers: ['normal'],
          title: 'fake',
          passed: true,
          error: null,
          checks: [{ label: 'fake check', ok: true }],
          leaks: zeroLeaks(),
        });
        doc.summary.scenarios += 1;
        doc.summary.passed += 1;
        doc.summary.byEntry.shared += 1;
        doc.summary.byTrigger.normal += 1;
      },
      'swapped-entry.json': doc => {
        const first = doc.scenarios.find(item => item.id === 'sdk.cancel_inflight');
        const second = doc.scenarios.find(item => item.id === 'live.cancel_pending');
        const entry = first.entry;
        first.entry = second.entry;
        second.entry = entry;
      },
      'swapped-triggers.json': doc => {
        const first = doc.scenarios.find(item => item.id === 'remote.disconnect_revoke_cleanup');
        const second = doc.scenarios.find(item => item.id === 'live.cancel_pending');
        const triggers = first.triggers;
        first.triggers = second.triggers;
        second.triggers = triggers;
      },
      'forged-title.json': doc => {
        doc.scenarios[0].title = 'forged title';
      },
      'reversed-scenarios.json': doc => {
        doc.scenarios.reverse();
      },
      'samples-one.json': doc => {
        doc.residualProcessSamples = 1;
      },
    };
    for (const [fileName, mutate] of Object.entries(tamperedDocuments)) {
      const tampered = makeValidDocument();
      mutate(tampered);
      const tamperedPath = path.join(dir, fileName);
      writeFileSync(tamperedPath, JSON.stringify(tampered), 'utf8');
      const tamperedResult = runCli(['--analyze', tamperedPath]);
      assert.notEqual(tamperedResult.status, 0, `${fileName} unexpectedly accepted: ${tamperedResult.stdout}`);
      assert.match(`${tamperedResult.stdout}\n${tamperedResult.stderr}`, /scenario|definition|unexpected|SCENARIOS order|residualProcessSamples/i);
    }

    const validPath = path.join(dir, 'valid.json');
    writeFileSync(validPath, JSON.stringify(makeValidDocument()), 'utf8');
    const accepted = runCli(['--analyze', validPath]);
    assert.equal(accepted.status, 0, `${accepted.stdout}\n${accepted.stderr}`);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('CLI injected leak probes fail closed with non-zero exit and do not write evidence', () => {
  const dir = makeTempDir('aap-runtime-leak-inject-');
  try {
    const expectedKey = {
      child: 'childProcesses',
      lease: 'leases',
      tempdir: 'tempDirs',
      wal: 'walHandles',
    };
    for (const kind of INJECT_LEAK_KINDS) {
      const outPath = path.join(dir, `inject-${kind}.json`);
      const result = runCli(['--out', outPath, '--inject-leak', kind]);
      assert.equal(result.status, 1, `inject ${kind} stdout=${result.stdout}\nstderr=${result.stderr}`);
      assert.equal(existsSync(outPath), false, `inject ${kind} must not write evidence`);
      assert.match(result.stderr, /injected/i);
      const payload = JSON.parse(result.stdout);
      assert.equal(payload.gate.ok, false);
      assert.deepEqual(payload.injectedLeaks.map(item => item.kind), [kind]);
      assert.ok(payload.leaks[expectedKey[kind]] > 0, `inject ${kind} did not surface ${expectedKey[kind]} leak: ${JSON.stringify(payload.leaks)}`);
      assert.equal(payload.cleanup.ok, true);
      assert.equal(payload.cleanup.tempRootAbsent, true);
      assert.equal(payload.residualProcesses, 0);
    }
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});

test('waitForResidualProcessesSettled uses bounded stable sampling and surfaces persistent residue', async () => {
  const sequence = [
    { count: 1, names: ['ChildProcess'] },
    { count: 0, names: [] },
    { count: 0, names: [] },
  ];
  let index = 0;
  const sleeps = [];
  const settled = await waitForResidualProcessesSettled({
    timeoutMs: 500,
    intervalMs: 25,
    inspect: () => sequence[Math.min(index++, sequence.length - 1)],
    sleepFn: async ms => { sleeps.push(ms); },
  });
  assert.equal(settled.settled, true);
  assert.equal(settled.count, 0);
  assert.equal(settled.samples, 3);
  assert.deepEqual(sleeps, [25, 25]);

  const flapping = await waitForResidualProcessesSettled({
    timeoutMs: 20,
    intervalMs: 5,
    inspect: (() => {
      let count = 0;
      return () => {
        const value = count;
        count = (count + 1) % 2;
        return { count: value, names: value ? ['ChildProcess'] : [] };
      };
    })(),
    sleepFn: async () => {},
  });
  assert.equal(flapping.settled, false);

  const persistent = await waitForResidualProcessesSettled({
    timeoutMs: 20,
    intervalMs: 5,
    inspect: () => ({ count: 1, names: ['ChildProcess'] }),
    sleepFn: async () => {},
  });
  assert.equal(persistent.settled, false);
  assert.equal(persistent.count, 1);
  assert.deepEqual(persistent.names, ['ChildProcess']);
});

test('CLI end-to-end clean-window run writes valid evidence with all leak counts zero', () => {
  const dir = makeTempDir('aap-runtime-leak-e2e-');
  try {
    const outPath = path.join(dir, 'runtime-leak-evidence.json');
    const result = runCli(['--out', outPath]);
    assert.equal(result.status, 0, `stdout:\n${result.stdout}\nstderr:\n${result.stderr}`);
    assert.equal(existsSync(outPath), true);
    const doc = JSON.parse(readFileSync(outPath, 'utf8'));
    const validation = validateBaselineDocument(doc);
    assert.equal(validation.ok, true, JSON.stringify(validation.failures));
    assert.equal(doc.scenarios.length, SCENARIOS.length);
    assert.equal(doc.summary.failed, 0);
    for (const scenario of doc.scenarios) {
      assert.equal(scenario.passed, true, `${scenario.id}: ${scenario.error}`);
      assert.deepEqual(scenario.leaks, zeroLeaks(), scenario.id);
    }
    assert.deepEqual(doc.leaks, { ...zeroLeaks(), total: 0 });
    assert.deepEqual(doc.globalLeaks, zeroLeaks());
    assert.deepEqual(doc.leakDetails, []);
    assert.equal(doc.cleanup.ok, true);
    assert.equal(doc.cleanup.tempRootAbsent, true);
    assert.equal(doc.residualProcesses, 0);
    assert.equal(doc.residualProcessSettled, true);
    assert.ok(Number.isFinite(doc.residualProcessWaitMs) && doc.residualProcessWaitMs >= 0);
    assert.ok(Number.isInteger(doc.residualProcessSamples) && doc.residualProcessSamples >= 2);
    assert.deepEqual(doc.setupErrors, []);
    assert.deepEqual(doc.injectedLeaks, []);
    assert.equal(doc.environment.syntheticOnly, true);
    assert.equal(doc.environment.hostSafe01, true);
    assert.equal(doc.environment.realDataDirTouched, false);
    assert.equal(doc.environment.usesRealRepoModules, true);
    assert.equal(doc.commitInfo.dirty, false);
    assert.match(doc.commit, /^[0-9a-f]{40}$/i);
    assert.match(doc.node, /^v\d+\./);
  } finally {
    rmSync(dir, { recursive: true, force: true });
  }
});
