import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { createHash } from 'node:crypto';
import { access, mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const moduleUrl = new URL('../scripts/okr-perf-baseline.mjs', import.meta.url).href;
const freezeGateUrl = new URL('../scripts/okr-perf-freeze-gate.mjs', import.meta.url).href;
const GIB = 1024 ** 3;

type FreezeGateModule = {
  SAMPLE_AT_TOLERANCE_MS: number;
  detectCpuContaminationWindows(
    samples: Array<{ elapsedSeconds: number; hostCpuBusyPct: any; at?: string }>,
    options?: { windowSeconds?: number; meanPct?: number },
  ): Array<{ startElapsedSeconds: number; endElapsedSeconds: number; sampleCount: number; maxWindowMeanCpuPct: number }>;
  evaluateFreezeEligibility(args: { result: any; monitor: any; runMeta?: any; resultBuffer?: Buffer | null }): {
    eligible: boolean;
    reasons: string[];
    checks: {
      sampleCount: number;
      cpuSampleCount: number;
      cpuUnavailableSampleCount: number;
      sampleAtDriftMaxMs: number | null;
    };
  };
  evaluatePrefix(prefix: string): Promise<{ eligible: boolean; reasons: string[] }>;
};

type Snapshot = {
  rssBytes: number;
  cpuTimeMs: number;
  processCount: number;
  pids: number[];
  treePids: number[];
  excludedProcessCount: number;
  unavailableProcessCount: number;
  commitBytes: number | null;
  vmmemWslRssBytes: number | null;
  physicalFreeBytes: number | null;
  commitFreeBytes: number | null;
};

type Sampler = {
  snapshot(rootPid: number): Promise<Snapshot>;
  findToken(token: string): Promise<Array<{ pid: number; name: string | null; commandLine: string | null }>>;
  close(): Promise<void>;
};

type PerfModule = {
  computeIdleCpuStats(samples: Array<{ elapsedMs: number; cpuTimeMs: number }>, logicalCpuCount: number): {
    timeDeltaMs: number | null;
    elapsedMs: number | null;
    percentSingleCore: number | null;
    percentOfSystem: number | null;
    logicalCpuCount: number | null;
    note: string | null;
  };
  parseSnapshotResponse(response: unknown): Snapshot;
  decodePowerShellStderr(input: Buffer | string): string;
  createProcessSampler(options?: { tempRoot?: string }): Promise<Sampler>;
  runIdle(args: {
    config: {
      hubPath: string;
      idleSeconds: number;
      sampleIntervalMs: number;
      startupTimeoutMs: number;
      shutdownTimeoutMs: number;
      progressPath?: string | null;
      progressIntervalMs?: number;
    };
    repoRoot: string;
    tempRoot: string;
    rootToken: string;
    sampler: Sampler;
    logicalCpuCount: number;
  }): Promise<any>;
  computeExitCode(result: any): number;
  computeFreezeEligibility(result: any): { eligible: boolean; reasons: string[] };
  LineRpcSampler: new (child: any, platform: string, options?: { cleanupDir?: string | null }) => {
    request(payload: unknown, timeoutMs?: number, options?: { rpcId?: string | null }): Promise<any>;
    snapshot(rootPid: number): Promise<Snapshot>;
    close(): Promise<void>;
  };
};

async function loadPerfModule(): Promise<PerfModule> {
  return await import(moduleUrl) as PerfModule;
}

test('computeIdleCpuStats calculates deltas and rejects non-monotonic input', async () => {
  const perf = await loadPerfModule();
  const positive = perf.computeIdleCpuStats([
    { elapsedMs: 1000, cpuTimeMs: 50 },
    { elapsedMs: 2000, cpuTimeMs: 125 },
    { elapsedMs: 6000, cpuTimeMs: 350 },
  ], 8);
  assert.equal(positive.timeDeltaMs, 300);
  assert.equal(positive.elapsedMs, 5000);
  assert.equal(positive.percentSingleCore, 6);
  assert.equal(positive.percentOfSystem, 0.75);
  assert.equal(positive.note, null);

  const zero = perf.computeIdleCpuStats([
    { elapsedMs: 500, cpuTimeMs: 46.875 },
    { elapsedMs: 5500, cpuTimeMs: 46.875 },
  ], 32);
  assert.equal(zero.timeDeltaMs, 0);
  assert.equal(zero.percentSingleCore, 0);
  assert.equal(zero.percentOfSystem, 0);

  const decreased = perf.computeIdleCpuStats([
    { elapsedMs: 1000, cpuTimeMs: 150 },
    { elapsedMs: 2000, cpuTimeMs: 100 },
  ], 8);
  assert.equal(decreased.timeDeltaMs, null);
  assert.equal(decreased.percentSingleCore, null);
  assert.match(decreased.note ?? '', /decreased/);

  const short = perf.computeIdleCpuStats([{ elapsedMs: 1000, cpuTimeMs: 10 }], 8);
  assert.equal(short.percentSingleCore, null);
  assert.match(short.note ?? '', /at least two samples/);

  const invalidCpuCount = perf.computeIdleCpuStats([
    { elapsedMs: 1000, cpuTimeMs: 10 },
    { elapsedMs: 2000, cpuTimeMs: 20 },
  ], 0);
  assert.equal(invalidCpuCount.percentSingleCore, null);
  assert.equal(invalidCpuCount.logicalCpuCount, null);
  assert.match(invalidCpuCount.note ?? '', /positive integer/);
});

test('parseSnapshotResponse validates fields and preserves sampler error details', async () => {
  const perf = await loadPerfModule();
  const parsed = perf.parseSnapshotResponse({
    ok: true,
    rssBytes: '1024',
    cpuTimeMs: '46.875',
    processCount: 2,
    pids: [100, '101'],
    treePids: ['100', 101, 102],
    excludedProcessCount: 1,
    unavailableProcessCount: 0,
  });
  assert.deepEqual(parsed, {
    rssBytes: 1024,
    cpuTimeMs: 46.875,
    commitBytes: null,
    vmmemWslRssBytes: null,
    physicalFreeBytes: null,
    commitFreeBytes: null,
    processCount: 2,
    pids: [100, 101],
    treePids: [100, 101, 102],
    excludedProcessCount: 1,
    unavailableProcessCount: 0,
  });

  const withResourceFields = perf.parseSnapshotResponse({
    ok: true,
    rssBytes: 2048,
    cpuTimeMs: 5,
    commitBytes: 4096,
    vmmemWslRssBytes: 8192,
    physicalFreeBytes: 16384,
    commitFreeBytes: 32768,
    processCount: 1,
    pids: [9],
  });
  assert.equal(withResourceFields.commitBytes, 4096);
  assert.equal(withResourceFields.vmmemWslRssBytes, 8192);
  assert.equal(withResourceFields.physicalFreeBytes, 16384);
  assert.equal(withResourceFields.commitFreeBytes, 32768);
  assert.throws(
    () => perf.parseSnapshotResponse({
      ok: true, rssBytes: 1, cpuTimeMs: 1, processCount: 1, pids: [1], commitBytes: -1,
    }),
    (error: any) => error?.code === 'SAMPLER_INVALID_RESPONSE',
  );

  const fallbackTree = perf.parseSnapshotResponse({
    ok: true,
    rssBytes: 1,
    cpuTimeMs: 2,
    processCount: 1,
    pids: [7],
  });
  assert.deepEqual(fallbackTree.treePids, [7]);

  assert.throws(
    () => perf.parseSnapshotResponse({ ok: true, rssBytes: -1, cpuTimeMs: 0, processCount: 1, pids: [] }),
    (error: any) => error?.code === 'SAMPLER_INVALID_RESPONSE',
  );
  assert.throws(
    () => perf.parseSnapshotResponse({ ok: true, rssBytes: 0, cpuTimeMs: 0, processCount: 1.5, pids: [] }),
    (error: any) => error?.code === 'SAMPLER_INVALID_RESPONSE',
  );
  assert.throws(
    () => perf.parseSnapshotResponse({ ok: true, rssBytes: 0, cpuTimeMs: 0, processCount: 1, pids: ['abc'] }),
    (error: any) => error?.code === 'SAMPLER_INVALID_RESPONSE',
  );
  assert.throws(
    () => perf.parseSnapshotResponse({
      ok: false,
      error: '内存不足',
      errorCode: 'OUT_OF_MEMORY',
      errorType: 'System.OutOfMemoryException',
    }),
    (error: any) => error?.code === 'SAMPLER_SNAPSHOT_ERROR'
      && error?.samplerErrorCode === 'OUT_OF_MEMORY'
      && error?.samplerErrorType === 'System.OutOfMemoryException'
      && String(error.message).includes('内存不足'),
  );
});

test('decodePowerShellStderr recovers GBK and CLIXML error text', async () => {
  const perf = await loadPerfModule();
  // GBK bytes for "内存不足" as produced by Windows PowerShell 5.1 stderr.
  const gbk = Buffer.from([0xC4, 0xDA, 0xB4, 0xE6, 0xB2, 0xBB, 0xD7, 0xE3]);
  assert.equal(perf.decodePowerShellStderr(gbk), '内存不足');
  assert.equal(perf.decodePowerShellStderr(Buffer.from('OutOfMemoryException', 'utf8')), 'OutOfMemoryException');

  const clixml = '<Objs Version="1.1.0.1" xmlns="http://schemas.microsoft.com/powershell/2004/04">'
    + '<S S="Error">OutOfMemory_x0020_Exception</S></Objs>';
  assert.equal(perf.decodePowerShellStderr(clixml), 'OutOfMemory Exception');
});

test('LineRpcSampler correlates replies by rpcId and ignores a late reply after timeout', async () => {
  const perf = await loadPerfModule();
  const fake = spawn(process.execPath, ['-e', [
    "const readline = require('node:readline');",
    "const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });",
    "let count = 0;",
    "rl.on('line', line => {",
    "  if (line === 'quit') process.exit(0);",
    "  count += 1;",
    "  const req = JSON.parse(line);",
    "  if (count === 1) {",
    "    setTimeout(() => process.stdout.write(JSON.stringify({ ok: true, rssBytes: 1, cpuTimeMs: 1, processCount: 1, pids: [1], rpcId: req.rpcId }) + '\\n'), 180);",
    "    return;",
    "  }",
    "  process.stdout.write(JSON.stringify({ ok: true, rssBytes: 22, cpuTimeMs: 22, processCount: 1, pids: [2], rpcId: req.rpcId }) + '\\n');",
    "});",
  ].join(' ')], {
    windowsHide: true,
    stdio: ['pipe', 'pipe', 'pipe'],
  });
  const sampler = new perf.LineRpcSampler(fake, 'win32');
  try {
    await assert.rejects(
      sampler.request({ op: 'snapshot', rootPid: 1 }, 50, { rpcId: 'first' }),
      (error: any) => error?.code === 'AAP_PERF_TIMEOUT',
    );
    // Wait for the late reply to be dropped, then ensure the next request
    // receives its own reply rather than the stale snapshot.
    await new Promise(resolve => setTimeout(resolve, 220));
    const second = await sampler.request({ op: 'snapshot', rootPid: 2 }, 2000, { rpcId: 'second' });
    assert.equal(second.rssBytes, 22);
    assert.equal(second.cpuTimeMs, 22);
    assert.deepEqual(second.pids, [2]);
    assert.equal(second.rpcId, 'second');
  } finally {
    await sampler.close();
  }
});

test('Windows sampler reports changing CPU time and working set over snapshots', async () => {
  if (process.platform !== 'win32') return;
  const perf = await loadPerfModule();
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-perf-test-'));
  const sampler = await perf.createProcessSampler({ tempRoot: root });
  const busySource = [
    "const deadline = Date.now() + 40000;",
    "let value = 0;",
    "while (Date.now() < deadline && process.stdin.readable !== null) {",
    "  for (let i = 0; i < 50000; i += 1) value = (value + i * 3) % 1000000007;",
    "  if (value === -1) process.stdout.write(String(value));",
    "}",
  ].join(' ');
  const child = spawn(process.execPath, ['-e', busySource], {
    windowsHide: true,
    stdio: ['pipe', 'ignore', 'ignore'],
  });
  try {
    const values: number[] = [];
    for (let index = 0; index < 6; index += 1) {
      const snap = await sampler.snapshot(child.pid!);
      assert.ok(snap.processCount >= 1, 'measured tree should include the busy root');
      assert.ok(snap.rssBytes > 0, 'measured tree should report working set');
      assert.ok(Number.isFinite(snap.cpuTimeMs) && snap.cpuTimeMs >= 0);
      values.push(snap.cpuTimeMs);
      await new Promise(resolve => setTimeout(resolve, 150));
    }
    assert.ok(new Set(values).size > 1, `CPU time should change across snapshots, got ${JSON.stringify(values)}`);
    for (let index = 1; index < values.length; index += 1) {
      assert.ok(values[index] >= values[index - 1], `CPU time must not decrease: ${JSON.stringify(values)}`);
    }
  } finally {
    try { child.kill('SIGKILL'); } catch { /* ignore */ }
    await new Promise<void>(resolve => child.once('exit', () => resolve()));
    await sampler.close();
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('self-test exits zero with explicit failure paths preserved', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-selftest-cmd-'));
  try {
    const child = spawn(process.execPath, [
      join(process.cwd(), 'scripts', 'okr-perf-baseline.mjs'),
      '--self-test',
    ], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', chunk => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));
    assert.equal(code, 0, `stderr=${stderr}`);
    const result = JSON.parse(stdout);
    assert.equal(result.ok, true);
    assert.equal(result.checks.idleHandshakeFailurePreserved, true);
    assert.equal(result.checks.idleEarlyExitDetected, true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('runIdle preserves OUT_OF_MEMORY detail while still closing hub and cleaning up', async () => {
  const perf = await loadPerfModule();
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-oom-test-'));
  const hub = join(root, 'fixture-hub.mjs');
  await writeFile(hub, [
    "import readline from 'node:readline';",
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'const send = payload => process.stdout.write(`${JSON.stringify(payload)}\\n`);',
    'rl.on("line", line => {',
    '  const message = JSON.parse(line);',
    '  if (message.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "aap_exoskeleton", version: "fixture" }, capabilities: { tools: {} } } });',
    '  } else if (message.method === "tools/list") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "fixture_tool", description: "fixture", inputSchema: { type: "object" } }] } });',
    '  }',
    '});',
  ].join('\n'), 'utf8');
  let closed = false;
  const oom = Object.assign(new Error('内存不足'), {
    code: 'SAMPLER_SNAPSHOT_ERROR',
    samplerErrorCode: 'OUT_OF_MEMORY',
    samplerErrorType: 'System.OutOfMemoryException',
  });
  const fakeSampler: Sampler = {
    snapshot: async () => { throw oom; },
    findToken: async () => [],
    close: async () => { closed = true; },
  };
  try {
    const idle = await perf.runIdle({
      config: {
        hubPath: hub,
        idleSeconds: 1,
        sampleIntervalMs: 100,
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 2000,
      },
      repoRoot: process.cwd(),
      tempRoot: root,
      rootToken: 'aap-okr-oom-fixture',
      sampler: fakeSampler,
      logicalCpuCount: 8,
    });
    assert.equal(idle.completed, false);
    assert.equal(idle.fail, 1);
    assert.equal(idle.success, 0);
    assert.equal(idle.errorCode, 'OUT_OF_MEMORY');
    assert.equal(idle.errorType, 'System.OutOfMemoryException');
    assert.match(idle.error, /内存不足/);
    assert.equal(idle.shutdown.cleanExit, true);
    assert.equal(perf.computeExitCode({ idle }), 1);
    const serialized = JSON.parse(JSON.stringify({ idle }));
    assert.equal(serialized.idle.errorCode, 'OUT_OF_MEMORY');
    assert.match(serialized.idle.error, /内存不足/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
  assert.equal(closed, false, 'runIdle leaves sampler ownership to the caller');
  await fakeSampler.close();
  assert.equal(closed, true);
});

test('runIdle records tree commit/vmmem/system samples and writes atomic progress evidence', async () => {
  const perf = await loadPerfModule();
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-progress-test-'));
  const hub = join(root, 'fixture-hub.mjs');
  const progressPath = join(root, 'progress.json');
  await writeFile(hub, [
    "import readline from 'node:readline';",
    'const rl = readline.createInterface({ input: process.stdin, crlfDelay: Infinity });',
    'const send = payload => process.stdout.write(`${JSON.stringify(payload)}\\n`);',
    'rl.on("line", line => {',
    '  const message = JSON.parse(line);',
    '  if (message.method === "initialize") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { protocolVersion: "2024-11-05", serverInfo: { name: "aap_exoskeleton", version: "fixture" }, capabilities: { tools: {} } } });',
    '  } else if (message.method === "tools/list") {',
    '    send({ jsonrpc: "2.0", id: message.id, result: { tools: [{ name: "fixture_tool", description: "fixture", inputSchema: { type: "object" } }] } });',
    '  }',
    '});',
  ].join('\n'), 'utf8');
  let tick = 0;
  const fakeSampler: Sampler = {
    snapshot: async (rootPid: number) => {
      tick += 1;
      return {
        rssBytes: 1000 * tick,
        cpuTimeMs: 10 * tick,
        commitBytes: 2000 * tick,
        vmmemWslRssBytes: 3000,
        physicalFreeBytes: 4000,
        commitFreeBytes: 5000,
        processCount: 1,
        pids: [rootPid],
        treePids: [rootPid],
        excludedProcessCount: 0,
        unavailableProcessCount: 0,
      } as Snapshot;
    },
    findToken: async () => [],
    close: async () => {},
  };
  try {
    const idle = await perf.runIdle({
      config: {
        hubPath: hub,
        idleSeconds: 1,
        sampleIntervalMs: 100,
        startupTimeoutMs: 5000,
        shutdownTimeoutMs: 2000,
        progressPath,
        progressIntervalMs: 1,
      },
      repoRoot: process.cwd(),
      tempRoot: root,
      rootToken: 'aap-okr-progress-fixture',
      sampler: fakeSampler,
      logicalCpuCount: 8,
    });
    assert.equal(idle.completed, true);
    assert.ok(idle.sampleCount > 0);
    assert.ok(idle.commit.sampleCount > 0, 'tree commit stats must be aggregated');
    assert.equal(idle.commit.maxBytes, 2000 * tick);
    assert.equal(idle.vmmemWsl.maxBytes, 3000);
    assert.equal(idle.systemMemory.physicalFreeBytes.maxBytes, 4000);
    assert.equal(idle.systemMemory.commitFreeBytes.maxBytes, 5000);
    assert.equal(idle.samples[0].commitBytes, 2000);
    assert.equal(idle.progressWriteError, null);
    const progress = JSON.parse(await readFile(progressPath, 'utf8'));
    assert.equal(progress.schema, 'aap.okr.perf-baseline');
    assert.equal(progress.phase, 'idle-finished');
    assert.equal(progress.completed, true);
    assert.equal(progress.sampleCount, idle.sampleCount);
    assert.ok(progress.commit.sampleCount > 0);
    assert.equal(progress.lastSample.commitBytes, 2000 * tick);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('baseline writes its final result JSON atomically to --output-path', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-output-test-'));
  const outputPath = join(root, 'result.json');
  try {
    const child = spawn(process.execPath, [
      join(process.cwd(), 'scripts', 'okr-perf-baseline.mjs'),
      '--json',
      '--runs', '1',
      '--idle-seconds', '0',
      '--startup-timeout-ms', '30000',
      '--shutdown-timeout-ms', '10000',
      '--output-path', outputPath,
    ], { cwd: process.cwd(), windowsHide: true, stdio: ['ignore', 'pipe', 'pipe'] });
    let stderr = '';
    child.stderr.on('data', chunk => { stderr += chunk.toString('utf8'); });
    const code = await new Promise<number | null>(resolve => child.on('close', resolve));
    assert.equal(code, 0, `stderr=${stderr}`);
    const result = JSON.parse(await readFile(outputPath, 'utf8'));
    assert.equal(result.schema, 'aap.okr.perf-baseline');
    assert.equal(result.exitCode, 0);
    assert.equal(result.coldStart.attempts, 1);
    assert.equal(result.coldStart.success, 1);
    assert.equal(result.cleanup.remaining, false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('computeExitCode rejects incomplete idle windows and cleanup failures', async () => {
  const perf = await loadPerfModule();
  const healthy = {
    coldStart: { fail: 0, timeout: 0, shutdownFailures: 0, shutdownTimeouts: 0, totalFailures: 0 },
    idle: {
      attempts: 1,
      completed: true,
      fail: 0,
      timeout: 0,
      earlyExit: false,
      error: null,
      shutdown: { cleanExit: true },
    },
    residual: { processCount: 0, alivePidsFromLastIdleSnapshot: [], leaseFilesRemaining: 0, error: null },
    cleanup: { attempted: true, removed: true, remaining: false, error: null },
  };
  assert.equal(perf.computeExitCode(healthy), 0);
  assert.equal(perf.computeExitCode({ ...healthy, idle: { ...healthy.idle, completed: false } }), 1);
  assert.equal(perf.computeExitCode({ ...healthy, idle: { ...healthy.idle, errorCode: 'OUT_OF_MEMORY' } }), 1);
  assert.equal(perf.computeExitCode({ ...healthy, cleanup: { ...healthy.cleanup, removed: false, remaining: true } }), 1);
});

// ---- Rectification tests (recheck Major-1/2/4 + thresholds/preflight) ----

async function loadFreezeGate(): Promise<FreezeGateModule> {
  return await import(freezeGateUrl) as FreezeGateModule;
}

type CommandResult = { code: number | null; stdout: string; stderr: string };

function runCommand(file: string, args: string[], options: { cwd?: string; env?: NodeJS.ProcessEnv } = {}): Promise<CommandResult> {
  return new Promise(resolve => {
    const child = spawn(file, args, {
      cwd: options.cwd ?? process.cwd(),
      env: options.env ?? process.env,
      windowsHide: true,
      stdio: ['ignore', 'pipe', 'pipe'],
    });
    let stdout = '';
    let stderr = '';
    child.stdout.on('data', (chunk: Buffer) => { stdout += chunk.toString('utf8'); });
    child.stderr.on('data', (chunk: Buffer) => { stderr += chunk.toString('utf8'); });
    child.on('error', error => resolve({ code: null, stdout, stderr: `${stderr}${String(error)}` }));
    child.on('close', code => resolve({ code, stdout, stderr }));
  });
}

async function fileExists(path: string): Promise<boolean> {
  try { await access(path); return true; } catch { return false; }
}

async function writeStubRepo(root: string, script: string): Promise<string> {
  const repo = join(root, 'stub-repo');
  await mkdir(join(repo, 'scripts'), { recursive: true });
  await writeFile(join(repo, 'scripts', 'okr-perf-baseline.mjs'), script, 'utf8');
  return repo;
}

const STUB_FINISH_SCRIPT = [
  "import { writeFileSync } from 'node:fs';",
  'const args = process.argv.slice(2);',
  'const get = name => args[args.indexOf(name) + 1];',
  'const finish = () => {',
  '_writeResult();',
  '};',
  'function _writeResult() {',
  '  const payload = JSON.stringify({ stub: true, runMode: get("--run-mode") });',
  '  writeFileSync(get("--output-path"), payload);',
  '  writeFileSync(get("--progress-path"), JSON.stringify({ partial: false, phase: "finished" }));',
  '  process.exit(0);',
  '}',
  'const delay = Number(process.env.STUB_DELAY_MS || "0");',
  'if (delay > 0) setTimeout(finish, delay); else finish();',
].join('\n');

const STUB_SLEEP_SCRIPT = 'setInterval(() => {}, 1000);\n';

async function writeSupervisorWrapper(root: string): Promise<string> {
  const wrapper = join(root, 'run_supervisor.py');
  await writeFile(wrapper, [
    'import importlib.util, json, os, sys',
    'spec = importlib.util.spec_from_file_location("okr_perf_supervisor", sys.argv[1])',
    'mod = importlib.util.module_from_spec(spec)',
    'spec.loader.exec_module(mod)',
    'phys_seq = os.environ.get("AAP_TEST_PHYS_BYTES_SEQ")',
    'if phys_seq:',
    '    values = [int(v) for v in phys_seq.split(",") if v]',
    '    commit_bytes = int(os.environ.get("AAP_TEST_COMMIT_BYTES", str(30 * 1024 ** 3)))',
    '    phys_state = {"i": 0}',
    '    def fake_memory_snapshot():',
    '        idx = min(phys_state["i"], len(values) - 1)',
    '        phys_state["i"] += 1',
    '        return {"totalPhysBytes": 64 * 1024 ** 3, "availPhysBytes": values[idx], "totalPageFileBytes": 128 * 1024 ** 3, "availPageFileBytes": commit_bytes, "memoryLoadPct": 20.0}',
    '    mod.memory_snapshot = fake_memory_snapshot',
    'cpu_zero = os.environ.get("AAP_TEST_CPU_ZERO_DELTA")',
    'if cpu_zero:',
    '    def fake_cpu_times_zero():',
    '        return (1_000_000, 1_000_000, 0)',
    '    mod.system_cpu_times = fake_cpu_times_zero',
    'cpu_busy = os.environ.get("AAP_TEST_CPU_BUSY_PCT")',
    'cpu_stuck_reads = int(os.environ.get("AAP_TEST_CPU_STUCK_READS", "0") or 0)',
    'if cpu_busy or cpu_stuck_reads:',
    '    busy = float(cpu_busy or "10")',
    '    cpu_state = {"n": 0}',
    '    def fake_cpu_times():',
    '        cpu_state["n"] += 1',
    '        if cpu_state["n"] <= cpu_stuck_reads:',
    '            return (1_000_000, 1_000_000, 0)',
    '        total = 1_000_000 * cpu_state["n"]',
    '        busy_units = int(total * busy / 100.0)',
    '        # GetSystemTimes reports kernel time inclusive of idle time.',
    '        return (total - busy_units, total, 0)',
    '    mod.system_cpu_times = fake_cpu_times',
    'sys.exit(mod.main(sys.argv[2:]))',
  ].join('\n'), 'utf8');
  return wrapper;
}

async function runSupervisor(root: string, args: string[], env: Record<string, string> = {}): Promise<CommandResult> {
  const wrapper = await writeSupervisorWrapper(root);
  const supervisorPath = join(process.cwd(), 'scripts', 'okr-perf-supervisor.py');
  const python = process.env.AAP_PERF_TEST_PYTHON || 'python';
  // -B keeps the repository free of scripts/__pycache__ bytecode artifacts.
  return await runCommand(python, ['-B', wrapper, supervisorPath, ...args], { env: { ...process.env, ...env } });
}

const IDLE_SAMPLES = Array.from({ length: 3601 }, (_, index) => ({ elapsedMs: index * 1000 + 500 }));

// Fixtures are intentionally `any`: the gate probes deliberately build
// malformed variants of these shapes.
function healthyPerfResult(): any {
  return {
    schema: 'aap.okr.perf-baseline',
    scriptVersion: '1.3.0',
    runMode: 'formal',
    freezeEligible: true,
    freezeReasons: [] as string[],
    exitCode: 0,
    fatalError: null,
    fatalErrorCode: null,
    contamination: { detected: false, reasons: [] as string[], windows: [] as Array<unknown> },
    collectedAt: '2026-12-20T00:00:00.000Z',
    durationMs: 3_615_000,
    config: { runs: 15, idleSeconds: 3600, sampleIntervalMs: 1000 },
    coldStart: { denominator: 15, attempts: 15, success: 15 },
    idle: {
      sampled: true,
      skipped: false,
      completed: true,
      earlyExit: false,
      durationSeconds: 3600,
      actualSamplingDurationMs: 3_600_500,
      sampleCount: IDLE_SAMPLES.length,
      sampleIntervalMs: 1000,
      samples: IDLE_SAMPLES,
    },
    residual: { processCount: 0, alivePidsFromLastIdleSnapshot: [] as number[], leaseFilesRemaining: 0 },
    cleanup: { attempted: true, removed: true, remaining: false },
  };
}

function healthyMonitor(): any {
  // Samples are anchored to monitor.startedAt (23:59:50Z) and cover the whole
  // monitor window up to finishedAt (01:00:20Z), including the result window
  // [00:00:00Z, 01:00:15Z].
  const startedAtMs = Date.UTC(2026, 11, 19, 23, 59, 50);
  const samples = Array.from({ length: 1816 }, (_, index) => ({
    elapsedSeconds: index * 2,
    at: new Date(startedAtMs + index * 2000).toISOString(),
    hostCpuBusyPct: 10,
  }));
  return {
    schema: 'aap.okr.perf-supervisor',
    schemaVersion: 4,
    scope: 'formal-60m-hub-idle-baseline',
    runMode: 'formal',
    freezeEligible: true,
    freezeReasons: [] as string[],
    contamination: {
      detected: false,
      reasons: [] as string[],
      windows: [] as Array<unknown>,
      rule: { rollingCpuWindowSeconds: 30, rollingCpuMeanPct: 40, fixed: true },
    },
    thresholds: { physFreeStopBelowBytes: 5 * GIB, physFreeWarnBelowBytes: 10 * GIB },
    idleSeconds: 3600,
    runs: 15,
    sampleIntervalSeconds: 2,
    startedAt: '2026-12-19T23:59:50.000Z',
    finishedAt: '2026-12-20T01:00:20.000Z',
    status: 'completed',
    exitCode: 0,
    exitCodeSource: 'child-process',
    supervisorTriggeredStop: false,
    jobObjectAttached: true,
    summary: { warningSampleCount: 0, stopTriggered: false },
    resultJson: { bytes: 0, sha256: '' },
    samples,
    processSamples: [{ sequence: 1 }],
  };
}

function bufferOf(value: unknown): Buffer {
  return Buffer.from(JSON.stringify(value), 'utf8');
}

function monitorForResult(monitor: any, resultBuffer: Buffer): any {
  return {
    ...monitor,
    resultJson: {
      bytes: resultBuffer.length,
      sha256: createHash('sha256').update(resultBuffer).digest('hex'),
    },
  };
}

test('computeFreezeEligibility rejects diagnostic, contaminated and dirty runs', async () => {
  const perf = await loadPerfModule();
  const clean = healthyPerfResult();
  assert.deepEqual(perf.computeFreezeEligibility(clean), { eligible: true, reasons: [] });
  const diagnostic = perf.computeFreezeEligibility({ ...clean, runMode: 'diagnostic' });
  assert.equal(diagnostic.eligible, false);
  assert.ok(diagnostic.reasons.includes('run_mode_diagnostic'));
  const contaminated = perf.computeFreezeEligibility({ ...clean, contamination: { detected: true } });
  assert.equal(contaminated.eligible, false);
  assert.ok(contaminated.reasons.includes('contamination_detected'));
  const dirty = perf.computeFreezeEligibility({
    ...clean,
    exitCode: 1,
    residual: { processCount: 2, alivePidsFromLastIdleSnapshot: [1], leaseFilesRemaining: 1 },
    cleanup: { attempted: true, removed: false, remaining: true },
  });
  assert.equal(dirty.eligible, false);
  for (const reason of ['non_zero_exit_code', 'residual_processes', 'lease_files_remaining', 'cleanup_incomplete']) {
    assert.ok(dirty.reasons.includes(reason), `missing reason ${reason}`);
  }
});

test('freeze gate accepts only clean formal evidence and rejects mislabeled or contaminated runs', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const resultBuffer = bufferOf(result);
  const monitor = monitorForResult(healthyMonitor(), resultBuffer);

  const clean = gate.evaluateFreezeEligibility({ result, monitor, resultBuffer });
  assert.equal(clean.eligible, true, `unexpected reasons: ${clean.reasons.join(', ')}`);

  // Diagnostic run mode (even if everything else looks clean).
  const diagnostic = gate.evaluateFreezeEligibility({
    result: { ...result, runMode: 'diagnostic', freezeEligible: false, freezeReasons: ['run_mode_diagnostic'] },
    monitor: { ...monitor, runMode: 'diagnostic', scope: 'diagnostic-run', freezeEligible: false, freezeReasons: ['run_mode_diagnostic'] },
    resultBuffer,
  });
  assert.equal(diagnostic.eligible, false);
  assert.ok(diagnostic.reasons.includes('result_run_mode_diagnostic'));
  assert.ok(diagnostic.reasons.includes('monitor_run_mode_diagnostic'));

  // Legacy evidence: monitor has no runMode/contamination but scope claims formal -> fail closed.
  const legacyMonitor = { ...monitor, runMode: undefined, contamination: undefined, scope: 'formal-60m-hub-idle-baseline' };
  const legacy = gate.evaluateFreezeEligibility({ result: { ...result, runMode: undefined }, monitor: legacyMonitor, resultBuffer });
  assert.equal(legacy.eligible, false);
  assert.ok(legacy.reasons.includes('monitor_run_mode_missing'));
  assert.ok(legacy.reasons.includes('monitor_scope_claims_formal'));
  assert.ok(legacy.reasons.includes('monitor_contamination_missing'));

  // Hot CPU window in raw samples is rejected even when the monitor claims clean.
  const hotSamples = monitor.samples.map((sample: any, index: number) => (
    index >= 100 && index <= 400 ? { ...sample, hostCpuBusyPct: 90 } : sample
  ));
  const hot = gate.evaluateFreezeEligibility({ result, monitor: { ...monitor, samples: hotSamples }, resultBuffer });
  assert.equal(hot.eligible, false);
  assert.ok(hot.reasons.includes('independent_cpu_contamination'));
  assert.ok(gate.detectCpuContaminationWindows(hotSamples).length >= 1);
  assert.equal(gate.detectCpuContaminationWindows(monitor.samples).length, 0);

  // Relaxed thresholds are rejected.
  const relaxed = gate.evaluateFreezeEligibility({
    result,
    monitor: { ...monitor, thresholds: { physFreeStopBelowBytes: GIB, physFreeWarnBelowBytes: 2 * GIB } },
    resultBuffer,
  });
  assert.ok(relaxed.reasons.includes('thresholds_stop_not_5gib'));
  assert.ok(relaxed.reasons.includes('thresholds_warn_not_10gib'));

  // Result JSON hash mismatch is rejected.
  const tamperedBuffer = bufferOf({ ...result, marked: true });
  const tampered = gate.evaluateFreezeEligibility({ result, monitor, resultBuffer: tamperedBuffer });
  assert.ok(tampered.reasons.includes('result_json_sha_mismatch'));

  // Sidecar marking the run diagnostic rejects the prefix on disk.
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-gate-test-'));
  try {
    const prefix = join(root, 'formal-looking-run');
    const onDiskResult = bufferOf(result);
    await writeFile(`${prefix}.json`, onDiskResult, 'utf8');
    await writeFile(`${prefix}.monitor.json`, JSON.stringify({
      ...monitor,
      resultJson: { bytes: onDiskResult.length, sha256: createHash('sha256').update(onDiskResult).digest('hex') },
    }), 'utf8');
    await writeFile(`${prefix}.runmeta.json`, JSON.stringify({ runMode: 'diagnostic', freezeEligible: false }), 'utf8');
    const verdict = await gate.evaluatePrefix(prefix);
    assert.equal(verdict.eligible, false);
    assert.ok(verdict.reasons.includes('run_meta_run_mode_diagnostic'));
    assert.ok(verdict.reasons.includes('run_meta_freeze_ineligible'));

    // Removing the diagnostic sidecar yields an eligible verdict for the same on-disk evidence.
    await rm(`${prefix}.runmeta.json`, { force: true });
    const withoutMeta = await gate.evaluatePrefix(prefix);
    assert.equal(withoutMeta.eligible, true, `unexpected reasons: ${withoutMeta.reasons.join(', ')}`);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('freeze gate recomputes contamination with the fixed rule and rejects declared relaxations', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const resultBuffer = bufferOf(result);
  const monitor = monitorForResult(healthyMonitor(), resultBuffer);

  // Every host sample is hot (the A1 counter-evidence shape).
  const hotSamples = monitor.samples.map((sample: any) => ({ ...sample, hostCpuBusyPct: 90 }));
  const hot = gate.evaluateFreezeEligibility({ result, monitor: { ...monitor, samples: hotSamples }, resultBuffer });
  assert.equal(hot.eligible, false);
  assert.ok(hot.reasons.includes('independent_cpu_contamination'));

  // The producer declares a relaxed rule and claims the run is clean.
  const relaxedRule = { rollingCpuWindowSeconds: 2, rollingCpuMeanPct: 99 };
  const declaredRelaxed = gate.evaluateFreezeEligibility({
    result,
    monitor: {
      ...monitor,
      samples: hotSamples,
      contamination: { detected: false, reasons: [], windows: [], rule: relaxedRule },
    },
    resultBuffer,
  });
  assert.equal(declaredRelaxed.eligible, false);
  assert.ok(declaredRelaxed.reasons.includes('contamination_rule_not_fixed'));
  assert.ok(declaredRelaxed.reasons.includes('independent_cpu_contamination'));

  // A declared relaxation alone (calm samples) is still a failure.
  const calmRelaxed = gate.evaluateFreezeEligibility({
    result,
    monitor: { ...monitor, contamination: { ...monitor.contamination, rule: relaxedRule } },
    resultBuffer,
  });
  assert.equal(calmRelaxed.eligible, false);
  assert.ok(calmRelaxed.reasons.includes('contamination_rule_not_fixed'));
  assert.equal(calmRelaxed.reasons.includes('independent_cpu_contamination'), false);

  // Same numbers as the fixed rule but fixed !== true is still not the fixed rule.
  const unfixedRule = { rollingCpuWindowSeconds: 30, rollingCpuMeanPct: 40, fixed: false };
  const declaredUnfixed = gate.evaluateFreezeEligibility({
    result,
    monitor: { ...monitor, contamination: { ...monitor.contamination, rule: unfixedRule } },
    resultBuffer,
  });
  assert.equal(declaredUnfixed.eligible, false);
  assert.ok(declaredUnfixed.reasons.includes('contamination_rule_not_fixed'));
  const unfixedResult = { ...result, contamination: { ...result.contamination, rule: unfixedRule } };
  const unfixedResultBuffer = bufferOf(unfixedResult);
  const unfixedResultVerdict = gate.evaluateFreezeEligibility({
    result: unfixedResult,
    monitor: monitorForResult(monitor, unfixedResultBuffer),
    resultBuffer: unfixedResultBuffer,
  });
  assert.equal(unfixedResultVerdict.eligible, false);
  assert.ok(unfixedResultVerdict.reasons.includes('result_contamination_rule_not_fixed'));

  // A missing rule declaration is rejected too.
  const missingRule = gate.evaluateFreezeEligibility({
    result,
    monitor: { ...monitor, contamination: { detected: false, reasons: [], windows: [] } },
    resultBuffer,
  });
  assert.equal(missingRule.eligible, false);
  assert.ok(missingRule.reasons.includes('monitor_contamination_rule_missing'));

  // Result-side declarations are checked as well.
  const resultRelaxed = { ...result, contamination: { ...result.contamination, rule: relaxedRule } };
  const resultRelaxedBuffer = bufferOf(resultRelaxed);
  const resultRelaxedVerdict = gate.evaluateFreezeEligibility({
    result: resultRelaxed,
    monitor: monitorForResult(monitor, resultRelaxedBuffer),
    resultBuffer: resultRelaxedBuffer,
  });
  assert.equal(resultRelaxedVerdict.eligible, false);
  assert.ok(resultRelaxedVerdict.reasons.includes('result_contamination_rule_not_fixed'));

  // The declared result rule alone (monitor fixed) still fails.
  const resultDetected = { ...result, contamination: { ...result.contamination, detected: true } };
  const resultDetectedBuffer = bufferOf(resultDetected);
  const resultDetectedVerdict = gate.evaluateFreezeEligibility({
    result: resultDetected,
    monitor: monitorForResult(monitor, resultDetectedBuffer),
    resultBuffer: resultDetectedBuffer,
  });
  assert.ok(resultDetectedVerdict.reasons.includes('result_contamination_detected'));
});

test('freeze gate rejects missing, non-numeric, sparse or out-of-range host CPU samples', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const resultBuffer = bufferOf(result);
  const monitor = monitorForResult(healthyMonitor(), resultBuffer);

  const clean = gate.evaluateFreezeEligibility({ result, monitor, resultBuffer });
  assert.equal(clean.eligible, true, `unexpected reasons: ${clean.reasons.join(', ')}`);
  assert.equal(clean.checks.cpuSampleCount, monitor.samples.length);
  assert.equal(clean.checks.cpuUnavailableSampleCount, 0);

  const expectCpuReason = (samples: any[], reason = 'monitor_cpu_samples_invalid', extra: string[] = []) => {
    const verdict = gate.evaluateFreezeEligibility({ result, monitor: { ...monitor, samples }, resultBuffer });
    assert.equal(verdict.eligible, false, `expected ${reason}`);
    assert.ok(verdict.reasons.includes(reason), `missing ${reason}; got ${verdict.reasons.join(', ')}`);
    for (const token of extra) assert.ok(verdict.reasons.includes(token), `missing ${token}; got ${verdict.reasons.join(', ')}`);
    return verdict;
  };

  // A single null CPU sample (supervisor total CPU delta <= 0) fails closed.
  const oneNull = monitor.samples.map((sample: any, index: number) => (
    index === 500 ? { ...sample, hostCpuBusyPct: null } : sample
  ));
  const oneNullVerdict = expectCpuReason(oneNull);
  assert.equal(oneNullVerdict.checks.cpuUnavailableSampleCount, 1);

  // Non-numeric, missing, NaN, Infinity and out-of-range values are rejected.
  expectCpuReason(monitor.samples.map((sample: any, index: number) => (
    index === 0 ? { ...sample, hostCpuBusyPct: 'n/a' } : sample
  )));
  expectCpuReason(monitor.samples.map((sample: any, index: number) => {
    if (index !== 0) return sample;
    const copy = { ...sample };
    delete copy.hostCpuBusyPct;
    return copy;
  }));
  expectCpuReason(monitor.samples.map((sample: any, index: number) => (
    index === 0 ? { ...sample, hostCpuBusyPct: Number.NaN } : sample
  )));
  expectCpuReason(monitor.samples.map((sample: any, index: number) => (
    index === 0 ? { ...sample, hostCpuBusyPct: Number.POSITIVE_INFINITY } : sample
  )));
  expectCpuReason(monitor.samples.map((sample: any, index: number) => (
    index === 0 ? { ...sample, hostCpuBusyPct: 150 } : sample
  )));
  expectCpuReason(monitor.samples.map((sample: any, index: number) => (
    index === 0 ? { ...sample, hostCpuBusyPct: -1 } : sample
  )));

  // Sparse coverage: one hot sample in ten with the rest missing must not bypass detection.
  const sparse = monitor.samples.map((sample: any, index: number) => (
    index % 10 === 0 ? { ...sample, hostCpuBusyPct: 95 } : { ...sample, hostCpuBusyPct: null }
  ));
  const sparseVerdict = expectCpuReason(sparse);
  assert.ok(sparseVerdict.checks.cpuSampleCount < sparseVerdict.checks.sampleCount);

  // Valid CPU samples that span less than one fixed 30 s window fail closed too.
  const narrowCpu = Array.from({ length: 11 }, (_, index) => ({
    elapsedSeconds: index * 2,
    at: new Date(Date.UTC(2026, 11, 19, 23, 59, 50) + index * 2000).toISOString(),
    hostCpuBusyPct: 10,
  }));
  expectCpuReason(narrowCpu, 'monitor_cpu_coverage_insufficient');
});

test('freeze gate binds sample timestamps to the monitor clock and the result window', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const resultBuffer = bufferOf(result);
  const monitor = monitorForResult(healthyMonitor(), resultBuffer);

  const clean = gate.evaluateFreezeEligibility({ result, monitor, resultBuffer });
  assert.equal(clean.eligible, true, `unexpected reasons: ${clean.reasons.join(', ')}`);
  assert.notEqual(clean.checks.sampleAtDriftMaxMs, null);
  assert.ok((clean.checks.sampleAtDriftMaxMs ?? Number.POSITIVE_INFINITY) <= gate.SAMPLE_AT_TOLERANCE_MS);

  const expectReason = (monitorVariant: any, reason: string) => {
    const verdict = gate.evaluateFreezeEligibility({ result, monitor: monitorVariant, resultBuffer });
    assert.equal(verdict.eligible, false, `expected ${reason}`);
    assert.ok(verdict.reasons.includes(reason), `missing ${reason}; got ${verdict.reasons.join(', ')}`);
    return verdict;
  };

  // Shift the wall clock by +3600 s: elapsedSeconds no longer matches `at`.
  const shifted = {
    ...monitor,
    samples: monitor.samples.map((sample: any) => ({
      ...sample,
      at: new Date(Date.parse(sample.at) + 3_600_000).toISOString(),
    })),
  };
  const shiftedVerdict = expectReason(shifted, 'monitor_sample_at_drift_exceeds_tolerance');
  assert.ok(shiftedVerdict.reasons.includes('monitor_sample_at_outside_window'));
  assert.ok(shiftedVerdict.reasons.includes('monitor_samples_not_covering_result_window'));

  // Zero overlap: monitor window still contains the result window, but the monitor's
  // samples end 65 minutes before the result window starts.
  const lateResult = { ...result, collectedAt: '2026-12-20T01:00:00.000Z' };
  const lateResultBuffer = bufferOf(lateResult);
  const zeroOverlap = gate.evaluateFreezeEligibility({
    result: lateResult,
    monitor: monitorForResult({ ...monitor, finishedAt: '2026-12-20T02:05:00.000Z' }, lateResultBuffer),
    resultBuffer: lateResultBuffer,
  });
  assert.equal(zeroOverlap.eligible, false);
  assert.ok(zeroOverlap.reasons.includes('monitor_samples_not_covering_result_window'), `got ${zeroOverlap.reasons.join(', ')}`);
  assert.equal(zeroOverlap.reasons.includes('result_window_outside_monitor_window'), false);
  assert.equal(zeroOverlap.reasons.includes('monitor_sample_at_drift_exceeds_tolerance'), false);

  // Out-of-order wall-clock samples.
  const outOfOrder = monitor.samples.map((sample: any, index: number) => {
    if (index === 20) return { ...sample, at: monitor.samples[21].at };
    if (index === 21) return { ...sample, at: monitor.samples[20].at };
    return sample;
  });
  expectReason({ ...monitor, samples: outOfOrder }, 'monitor_sample_at_not_increasing');

  // Duplicate wall-clock timestamps.
  const duplicated = monitor.samples.map((sample: any, index: number) => (
    index === 20 ? { ...sample, at: monitor.samples[19].at } : sample
  ));
  expectReason({ ...monitor, samples: duplicated }, 'monitor_sample_at_not_increasing');

  // Unparseable wall-clock timestamp.
  const invalidAt = monitor.samples.map((sample: any, index: number) => (
    index === 5 ? { ...sample, at: 'not-a-timestamp' } : sample
  ));
  expectReason({ ...monitor, samples: invalidAt }, 'monitor_sample_at_invalid');
});

test('freeze gate validates result durationMs and idle sample continuity', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const monitor = monitorForResult(healthyMonitor(), bufferOf(result));

  const expectResultReason = (resultVariant: any, reason: string) => {
    const buffer = bufferOf(resultVariant);
    const verdict = gate.evaluateFreezeEligibility({
      result: resultVariant,
      monitor: monitorForResult(monitor, buffer),
      resultBuffer: buffer,
    });
    assert.equal(verdict.eligible, false, `expected ${reason}`);
    assert.ok(verdict.reasons.includes(reason), `missing ${reason}; got ${verdict.reasons.join(', ')}`);
    return verdict;
  };

  // R1: durationMs of 1 s cannot pass even though the window clocks stay self-consistent.
  const r1 = expectResultReason({ ...result, durationMs: 1000 }, 'result_duration_too_short');
  assert.ok(r1.reasons.includes('result_duration_shorter_than_idle'));
  // durationMs below the idle sampler's own measured duration.
  expectResultReason({ ...result, durationMs: 3_600_000 }, 'result_duration_shorter_than_idle');

  // R2: idle samples packed into the first seconds plus one final sample leave a huge gap.
  const r2Samples = [...IDLE_SAMPLES.slice(0, 6), { elapsedMs: 3_600_500 }];
  const r2 = {
    ...result,
    idle: { ...result.idle, samples: r2Samples, sampleCount: r2Samples.length },
  };
  expectResultReason(r2, 'result_idle_sample_gap_exceeds_tolerance');

  // Non-increasing and non-numeric idle elapsed values are rejected.
  const nonIncreasing = IDLE_SAMPLES.map((sample, index) => (
    index === 10 ? { elapsedMs: IDLE_SAMPLES[9].elapsedMs } : sample
  ));
  expectResultReason(
    { ...result, idle: { ...result.idle, samples: nonIncreasing } },
    'result_idle_sample_times_not_increasing',
  );
  const nonNumeric = IDLE_SAMPLES.map((sample, index) => (
    index === 10 ? { elapsedMs: 'oops' } : sample
  ));
  expectResultReason(
    { ...result, idle: { ...result.idle, samples: nonNumeric } },
    'result_idle_sample_times_invalid',
  );

  // First idle sample arrives later than the tolerance.
  const lateSamples = IDLE_SAMPLES.map(sample => ({ elapsedMs: sample.elapsedMs + 20_000 }));
  expectResultReason(
    { ...result, idle: { ...result.idle, samples: lateSamples } },
    'result_idle_first_sample_too_late',
  );
});

test('freeze gate rejects runs that are not a full 60 minute 15 cold-start formal baseline', async () => {
  const gate = await loadFreezeGate();
  const result = healthyPerfResult();
  const resultBuffer = bufferOf(result);
  const monitor = monitorForResult(healthyMonitor(), resultBuffer);
  assert.equal(gate.evaluateFreezeEligibility({ result, monitor, resultBuffer }).eligible, true);

  const expectReason = (verdict: any, reason: string) => {
    assert.equal(verdict.eligible, false, `expected ${reason}; got ${verdict.reasons.join(', ')}`);
    assert.ok(verdict.reasons.includes(reason), `missing ${reason}; got ${verdict.reasons.join(', ')}`);
  };

  // Short idle window (A2 probe shape).
  const shortResult = {
    ...result,
    config: { ...result.config, idleSeconds: 10 },
    idle: { ...result.idle, durationSeconds: 10, actualSamplingDurationMs: 10_000 },
  };
  const shortBuffer = bufferOf(shortResult);
  const short = gate.evaluateFreezeEligibility({
    result: shortResult,
    monitor: monitorForResult({ ...monitor, idleSeconds: 10 }, shortBuffer),
    resultBuffer: shortBuffer,
  });
  expectReason(short, 'monitor_idle_seconds_not_3600');
  expectReason(short, 'result_idle_seconds_not_3600');
  expectReason(short, 'result_idle_duration_not_3600');
  expectReason(short, 'result_idle_sampling_too_short');

  // Too few cold starts.
  const fewRunsResult = {
    ...result,
    config: { ...result.config, runs: 1 },
    coldStart: { ...result.coldStart, attempts: 1 },
  };
  const fewRunsBuffer = bufferOf(fewRunsResult);
  const fewRuns = gate.evaluateFreezeEligibility({
    result: fewRunsResult,
    monitor: monitorForResult({ ...monitor, runs: 1 }, fewRunsBuffer),
    resultBuffer: fewRunsBuffer,
  });
  expectReason(fewRuns, 'monitor_runs_not_15');
  expectReason(fewRuns, 'result_runs_not_15');
  expectReason(fewRuns, 'result_cold_start_attempts_not_15');

  // Sample gap above tolerance.
  const gapped = { ...monitor, samples: monitor.samples.filter((_: any, index: number) => index < 500 || index > 530) };
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: gapped, resultBuffer }),
    'monitor_sample_gap_exceeds_tolerance',
  );

  // Samples do not cover the window.
  const truncated = { ...monitor, samples: monitor.samples.slice(0, 100) };
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: truncated, resultBuffer }),
    'monitor_samples_not_covering_window',
  );

  // A single-sample monitor can never be frozen.
  const single = { ...monitor, samples: monitor.samples.slice(0, 1) };
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: single, resultBuffer }),
    'monitor_samples_not_covering_window',
  );

  // First sample arrives too late.
  const late = {
    ...monitor,
    samples: monitor.samples.map((sample: any) => ({ ...sample, elapsedSeconds: sample.elapsedSeconds + 20 })),
  };
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: late, resultBuffer }),
    'monitor_first_sample_too_late',
  );

  // Result idle not completed / too short / samples not covering / count mismatch.
  expectReason(
    gate.evaluateFreezeEligibility({ result: { ...result, idle: { ...result.idle, completed: false } }, monitor, resultBuffer }),
    'result_idle_not_completed',
  );
  const idleShort = { ...result, idle: { ...result.idle, actualSamplingDurationMs: 3_599_000 } };
  const idleShortBuffer = bufferOf(idleShort);
  expectReason(
    gate.evaluateFreezeEligibility({
      result: idleShort,
      monitor: monitorForResult(monitor, idleShortBuffer),
      resultBuffer: idleShortBuffer,
    }),
    'result_idle_sampling_too_short',
  );
  const idleTruncated = { ...result, idle: { ...result.idle, samples: IDLE_SAMPLES.slice(0, 100), sampleCount: 100 } };
  const idleTruncatedBuffer = bufferOf(idleTruncated);
  expectReason(
    gate.evaluateFreezeEligibility({
      result: idleTruncated,
      monitor: monitorForResult(monitor, idleTruncatedBuffer),
      resultBuffer: idleTruncatedBuffer,
    }),
    'result_idle_samples_not_covering_window',
  );
  const idleCountMismatch = { ...result, idle: { ...result.idle, sampleCount: IDLE_SAMPLES.length - 1 } };
  const idleCountMismatchBuffer = bufferOf(idleCountMismatch);
  expectReason(
    gate.evaluateFreezeEligibility({
      result: idleCountMismatch,
      monitor: monitorForResult(monitor, idleCountMismatchBuffer),
      resultBuffer: idleCountMismatchBuffer,
    }),
    'result_idle_sample_count_mismatch',
  );

  // Window clocks must be self-consistent.
  const outside = { ...result, collectedAt: '2026-12-20T02:00:00.000Z' };
  const outsideBuffer = bufferOf(outside);
  expectReason(
    gate.evaluateFreezeEligibility({
      result: outside,
      monitor: monitorForResult(monitor, outsideBuffer),
      resultBuffer: outsideBuffer,
    }),
    'result_window_outside_monitor_window',
  );
  const shortMonitorWindow = { ...monitor, startedAt: '2026-12-20T00:00:00.000Z', finishedAt: '2026-12-20T00:10:00.000Z' };
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: shortMonitorWindow, resultBuffer }),
    'monitor_window_too_short',
  );
  expectReason(
    gate.evaluateFreezeEligibility({ result: { ...result, collectedAt: undefined, durationMs: null }, monitor, resultBuffer }),
    'window_clock_missing',
  );

  // Producer versions must be the ones the gate understands.
  expectReason(
    gate.evaluateFreezeEligibility({ result, monitor: { ...monitor, schemaVersion: 3 }, resultBuffer }),
    'monitor_schema_version_not_4',
  );
  expectReason(
    gate.evaluateFreezeEligibility({ result: { ...result, scriptVersion: '1.2.0' }, monitor, resultBuffer }),
    'result_script_version_mismatch',
  );
  expectReason(
    gate.evaluateFreezeEligibility({ result: { ...result, scriptVersion: undefined }, monitor, resultBuffer }),
    'result_script_version_missing',
  );

  // A result without freeze reasons cannot be frozen.
  expectReason(
    gate.evaluateFreezeEligibility({ result: { ...result, freezeReasons: undefined }, monitor, resultBuffer }),
    'result_freeze_reasons_missing',
  );
});

test('supervisor propagates a failing child exit code and records matching evidence', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-exit-'));
  try {
    const stubRepo = await writeStubRepo(root, 'process.exit(7);\n');
    const prefix = join(root, 'exit7');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ]);
    assert.equal(run.code, 7, `stderr=${run.stderr}`);
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '7');
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.exitCode, 7);
    assert.equal(monitor.exitCodeSource, 'child-process');
    assert.equal(monitor.runMode, 'diagnostic');
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('run_mode_diagnostic'));
    assert.ok(monitor.freezeReasons.includes('non_zero_exit_code'));
    assert.equal(monitor.thresholds.physFreeStopBelowBytes, 5 * GIB);
    assert.equal(monitor.thresholds.physFreeWarnBelowBytes, 10 * GIB);
    assert.equal(monitor.contamination.rule.rollingCpuMeanPct, 40);
    assert.equal(monitor.contamination.rule.rollingCpuWindowSeconds, 30);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor exits zero for a clean diagnostic child and records result hash', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-ok-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'diag-ok');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], { STUB_DELAY_MS: '450' });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '0');
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'completed');
    assert.equal(monitor.exitCode, 0);
    assert.equal(monitor.exitCodeSource, 'child-process');
    assert.equal(monitor.runMode, 'diagnostic');
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('run_mode_diagnostic'));
    assert.equal(monitor.contamination.detected, false);
    const resultBytes = await readFile(`${prefix}.json`);
    assert.equal(monitor.resultJson.bytes, resultBytes.length);
    assert.equal(monitor.resultJson.sha256, createHash('sha256').update(resultBytes).digest('hex'));
    assert.equal(monitor.samples.length > 0, true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor warns below 10 GiB and hard-stops below 5 GiB with exit code 124', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-stop-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_SLEEP_SCRIPT);
    const prefix = join(root, 'threshold');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.05',
    ], {
      AAP_TEST_PHYS_BYTES_SEQ: [12 * GIB, 12 * GIB, 9 * GIB, 9 * GIB, 4 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
    });
    assert.equal(run.code, 124, `stderr=${run.stderr}`);
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '124');
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'stopped-memory-threshold-missing-result-json');
    assert.equal(monitor.exitCode, 124);
    assert.equal(monitor.exitCodeSource, 'supervisor-threshold-124');
    assert.equal(monitor.supervisorTriggeredStop, true);
    assert.equal(monitor.trigger.reason, 'phys_free_below_5GiB');
    assert.ok(monitor.summary.warningSampleCount >= 1, 'expected a below-10-GiB warning sample');
    assert.ok(monitor.samples.some((sample: any) => sample.belowWarnThreshold === true));
    assert.ok(monitor.samples.some((sample: any) => sample.belowStopThreshold === true));
    assert.equal(monitor.contamination.detected, true);
    assert.ok(monitor.contamination.reasons.includes('phys_free_below_warn_threshold'));
    assert.ok(monitor.contamination.reasons.includes('phys_free_below_stop_threshold'));
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('supervisor_triggered_stop'));
    assert.ok(monitor.freezeReasons.includes('result_json_missing'));
    assert.ok(monitor.childPid > 0);
    let alive = true;
    try { process.kill(monitor.childPid, 0); } catch { alive = false; }
    assert.equal(alive, false, 'threshold stop must terminate the measured child');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor formal preflight refuses to start when memory gates are not met', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-pre-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_SLEEP_SCRIPT);
    const prefix = join(root, 'preflight-fail');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
    ], {
      AAP_TEST_PHYS_BYTES_SEQ: [14 * GIB, 14 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
    });
    assert.equal(run.code, 3, `stderr=${run.stderr}`);
    assert.match(run.stderr, /formal preflight failed/);
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '3');
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'preflight-failed');
    assert.equal(monitor.exitCode, 3);
    assert.equal(monitor.runMode, 'formal');
    assert.equal(monitor.preflight.required, true);
    assert.equal(monitor.preflight.passed, false);
    assert.equal(monitor.preflight.gates.physFreeAboveMin, false);
    assert.equal(monitor.preflight.gates.commitFreeAboveMin, true);
    assert.equal(monitor.childPid, null);
    assert.equal(monitor.jobObjectAttached, false);
    assert.equal(monitor.freezeEligible, false);
    assert.equal(await fileExists(`${prefix}.supervisor.pid.txt`), false);
    assert.equal(await fileExists(`${prefix}.stderr.txt`), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor marks a diagnostic run contaminated when host CPU stays hot', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-hot-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'diagnostic-hot');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'diagnostic',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
      '--contamination-window-seconds', '0.5',
      '--contamination-cpu-mean-pct', '40',
    ], {
      STUB_DELAY_MS: '1600',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '90',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'completed');
    assert.equal(monitor.runMode, 'diagnostic');
    assert.equal(monitor.contamination.rule.fixed, false);
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('contamination_detected'));
    assert.ok(monitor.freezeReasons.includes('host_cpu_rolling_mean_above_threshold'));
    assert.equal(monitor.contamination.detected, true);
    assert.ok(monitor.contamination.windows.length >= 1);
    assert.ok(monitor.contamination.windows[0].maxWindowMeanCpuPct >= 40);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor marks a clean formal run as freeze-eligible', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-formal-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-clean');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], {
      STUB_DELAY_MS: '900',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '10',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'completed');
    assert.equal(monitor.runMode, 'formal');
    assert.equal(monitor.contamination.rule.rollingCpuWindowSeconds, 30);
    assert.equal(monitor.contamination.rule.rollingCpuMeanPct, 40);
    assert.equal(monitor.contamination.rule.fixed, true);
    assert.equal(monitor.preflight.passed, true);
    assert.equal(monitor.freezeEligible, true, `freezeReasons=${JSON.stringify(monitor.freezeReasons)}`);
    assert.deepEqual(monitor.freezeReasons, []);
    assert.equal(monitor.contamination.detected, false);
    assert.equal(monitor.samples.length > 0, true);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor refuses to relax the contamination rule in formal mode', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-refuse-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-relaxed');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--contamination-window-seconds', '2',
      '--contamination-cpu-mean-pct', '99',
    ], {
      STUB_DELAY_MS: '900',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '90',
    });
    assert.equal(run.code, 4, `stdout=${run.stdout} stderr=${run.stderr}`);
    assert.match(run.stderr, /refusing formal contamination rule override/);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'formal-contamination-rule-refused');
    assert.equal(monitor.exitCode, 4);
    assert.equal(monitor.exitCodeSource, 'supervisor-formal-contamination-rule-refused');
    assert.equal(monitor.runMode, 'formal');
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('formal_contamination_rule_override_refused'));
    assert.equal(monitor.refusal.requestedMeanPct, 99);
    assert.equal(monitor.refusal.requestedWindowSeconds, 2);
    assert.equal(monitor.refusal.fixedMeanPct, 40);
    assert.equal(monitor.refusal.fixedWindowSeconds, 30);
    assert.equal(monitor.childPid, null);
    assert.equal(monitor.jobObjectAttached, false);
    assert.equal(monitor.samples.length, 0);
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '4');
    // Nothing was measured and no pid file was written.
    await assert.rejects(readFile(`${prefix}.supervisor.pid.txt`, 'utf8'));
    await assert.rejects(readFile(`${prefix}.json`, 'utf8'));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor records unavailable host CPU samples and blocks formal freeze', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-nocpu-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-nocpu');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], {
      STUB_DELAY_MS: '500',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_ZERO_DELTA: '1',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    // Bounded retries must not stall the run: it still completes and records samples.
    assert.equal(monitor.status, 'completed');
    assert.equal(monitor.samples.length > 0, true);
    assert.ok(monitor.samples.every((sample: any) => sample.hostCpuBusyPct === null));
    assert.equal(monitor.summary.cpuUnavailableSampleCount, monitor.samples.length);
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('host_cpu_sample_unavailable'));
    const gate = await loadFreezeGate();
    const verdict = await gate.evaluatePrefix(prefix);
    assert.equal(verdict.eligible, false);
    assert.ok(verdict.reasons.includes('monitor_cpu_samples_invalid'));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor records a finite host CPU value on the first sample', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-firstcpu-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-first-cpu');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], {
      STUB_DELAY_MS: '900',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '10',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.samples.length > 0, true);
    const first = monitor.samples[0];
    assert.equal(first.sequence, 1);
    assert.equal(typeof first.hostCpuBusyPct, 'number');
    assert.ok(Number.isFinite(first.hostCpuBusyPct), `first sample CPU=${first.hostCpuBusyPct}`);
    assert.ok(first.hostCpuBusyPct >= 0 && first.hostCpuBusyPct <= 100, `first sample CPU=${first.hostCpuBusyPct}`);
    assert.equal(monitor.summary.cpuUnavailableSampleCount, 0);
    assert.equal(monitor.freezeReasons.includes('host_cpu_sample_unavailable'), false, JSON.stringify(monitor.freezeReasons));
    const gate = await loadFreezeGate();
    const verdict = await gate.evaluatePrefix(prefix);
    assert.equal(verdict.reasons.includes('monitor_cpu_samples_invalid'), false, JSON.stringify(verdict.reasons));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor retries a delta-less host CPU read instead of recording null', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-stuckcpu-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-stuck-cpu');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], {
      STUB_DELAY_MS: '900',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '10',
      // The first reads fall inside one timer tick (zero delta); the counters
      // advance afterwards, so no sample may record null.
      AAP_TEST_CPU_STUCK_READS: '3',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.samples.length > 0, true);
    assert.ok(monitor.samples.every((sample: any) => typeof sample.hostCpuBusyPct === 'number'
      && Number.isFinite(sample.hostCpuBusyPct)
      && sample.hostCpuBusyPct >= 0 && sample.hostCpuBusyPct <= 100),
    `samples=${JSON.stringify(monitor.samples.map((sample: any) => sample.hostCpuBusyPct))}`);
    assert.equal(monitor.summary.cpuUnavailableSampleCount, 0);
    assert.equal(monitor.freezeReasons.includes('host_cpu_sample_unavailable'), false, JSON.stringify(monitor.freezeReasons));
    const gate = await loadFreezeGate();
    const verdict = await gate.evaluatePrefix(prefix);
    assert.equal(verdict.reasons.includes('monitor_cpu_samples_invalid'), false, JSON.stringify(verdict.reasons));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor records null CPU for every sample when counters stay stuck past the retry limit', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-stuckcpu-e2e-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const prefix = join(root, 'formal-stuck-cpu-e2e');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.2',
      '--process-sample-interval', '100',
      '--monitor-write-interval', '0.1',
    ], {
      STUB_DELAY_MS: '4000',
      AAP_TEST_PHYS_BYTES_SEQ: [30 * GIB, 30 * GIB].join(','),
      AAP_TEST_COMMIT_BYTES: String(30 * GIB),
      AAP_TEST_CPU_BUSY_PCT: '10',
      // Warm-up burns 4 reads and every sample burns 1 + 20 retries, so the
      // counters must stay stuck for the whole short run for each sample to
      // exhaust its retries and record null.
      AAP_TEST_CPU_STUCK_READS: '100000',
    });
    assert.equal(run.code, 0, `stderr=${run.stderr}`);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'completed');
    assert.ok(monitor.samples.length >= 2, `samples=${monitor.samples.length}`);
    assert.ok(monitor.samples.every((sample: any) => sample.hostCpuBusyPct === null),
      `samples=${JSON.stringify(monitor.samples.map((sample: any) => sample.hostCpuBusyPct))}`);
    assert.equal(monitor.summary.cpuUnavailableSampleCount, monitor.samples.length);
    assert.equal(monitor.freezeEligible, false);
    assert.ok(monitor.freezeReasons.includes('host_cpu_sample_unavailable'), JSON.stringify(monitor.freezeReasons));
    // Real gate CLI exit code, not only the in-process verdict.
    const gateRun = await runCommand(process.execPath, [
      join(process.cwd(), 'scripts', 'okr-perf-freeze-gate.mjs'),
      '--prefix', prefix,
    ]);
    assert.notEqual(gateRun.code, 0, `stdout=${gateRun.stdout} stderr=${gateRun.stderr}`);
    const verdict = JSON.parse(gateRun.stdout);
    assert.equal(verdict.eligible, false);
    assert.ok(verdict.reasons.includes('monitor_cpu_samples_invalid'), JSON.stringify(verdict.reasons));
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor rejects non-finite contamination parameters before writing evidence', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-nan-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_FINISH_SCRIPT);
    const variants: Array<[string, string]> = [
      ['--contamination-cpu-mean-pct', 'nan'],
      ['--contamination-window-seconds', 'inf'],
    ];
    for (let index = 0; index < variants.length; index += 1) {
      const [flag, value] = variants[index];
      const prefix = join(root, `nan-${index}`);
      const run = await runSupervisor(root, [
        '--prefix', prefix,
        '--repo', stubRepo,
        '--node', process.execPath,
        '--runs', '1',
        '--idle-seconds', '0',
        '--sample-interval', '0.1',
        flag, value,
      ]);
      assert.equal(run.code, 2, `stderr=${run.stderr}`);
      assert.match(run.stderr, /finite number/);
      assert.equal(await fileExists(`${prefix}.monitor.json`), false);
      assert.equal(await fileExists(`${prefix}.exitcode.txt`), false);
      assert.equal(await fileExists(`${prefix}.json`), false);
    }
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor propagates formal contamination rule refusal through --detach with exit code 4', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-detach-refuse-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_SLEEP_SCRIPT);
    const prefix = join(root, 'detach-refused');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--run-mode', 'formal',
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--contamination-cpu-mean-pct', '99',
      '--detach',
      '--detach-ready-timeout', '10',
    ]);
    assert.equal(run.code, 4, `stdout=${run.stdout} stderr=${run.stderr}`);
    const payload = JSON.parse(run.stderr.trim().split('\n').at(-1) ?? '{}');
    assert.equal(payload.detached, true);
    assert.equal(payload.ready, false);
    assert.equal(payload.refused, true);
    assert.match(String(payload.reason), /refused/);
    const monitor = JSON.parse(await readFile(`${prefix}.monitor.json`, 'utf8'));
    assert.equal(monitor.status, 'formal-contamination-rule-refused');
    assert.equal(monitor.exitCode, 4);
    for (let attempt = 0; attempt < 40 && !(await fileExists(`${prefix}.exitcode.txt`)); attempt += 1) {
      await new Promise(resolve => setTimeout(resolve, 50));
    }
    assert.equal((await readFile(`${prefix}.exitcode.txt`, 'utf8')).trim(), '4');
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor detach fails visibly with non-zero exit when it cannot become ready', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-detach-'));
  try {
    const stubRepo = await writeStubRepo(root, STUB_SLEEP_SCRIPT);
    const prefix = join(root, 'detach-blocked');
    await writeFile(`${prefix}.json`, '{}', 'utf8');
    const run = await runSupervisor(root, [
      '--prefix', prefix,
      '--repo', stubRepo,
      '--node', process.execPath,
      '--runs', '1',
      '--idle-seconds', '0',
      '--sample-interval', '0.1',
      '--process-sample-interval', '100',
      '--detach',
      '--detach-ready-timeout', '5',
    ]);
    assert.equal(run.code, 3, `stdout=${run.stdout} stderr=${run.stderr}`);
    const payload = JSON.parse(run.stderr.trim().split('\n').at(-1) ?? '{}');
    assert.equal(payload.detached, true);
    assert.equal(payload.ready, false);
    assert.match(String(payload.reason), /exited before becoming ready|timed out/);
    assert.equal(run.stdout.includes('"ready": true'), false);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});

test('supervisor helper logic: contamination windows, freeze reasons, preflight and detach readiness', { skip: process.platform !== 'win32' }, async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-okr-sup-helpers-'));
  try {
    const checker = join(root, 'check_helpers.py');
    await writeFile(checker, [
      'import importlib.util, json, pathlib, shutil, sys, tempfile, time',
      'spec = importlib.util.spec_from_file_location("okr_perf_supervisor", sys.argv[1])',
      'mod = importlib.util.module_from_spec(spec)',
      'spec.loader.exec_module(mod)',
      'GIB = 1024 ** 3',
      '# 1. contamination windows: calm samples produce none, hot trailing mean produces one window.',
      'calm = [{"elapsedSeconds": index * 2.0, "hostCpuBusyPct": 10.0, "at": f"t{index}"} for index in range(40)]',
      'assert mod.contamination_windows(calm, 30.0, 40.0) == []',
      'hot = [{"elapsedSeconds": index * 2.0, "hostCpuBusyPct": 90.0 if 5 <= index <= 30 else 10.0, "at": f"t{index}"} for index in range(40)]',
      'windows = mod.contamination_windows(hot, 30.0, 40.0)',
      'assert len(windows) == 1, windows',
      'assert windows[0]["maxWindowMeanCpuPct"] >= 40.0',
      'assert windows[0]["startElapsedSeconds"] > 10.0',
      '# 2. freeze reasons.',
      'clean_contamination = mod.build_contamination([], [], False, 30.0, 40.0)',
      'assert clean_contamination["detected"] is False',
      'assert mod.evaluate_freeze_reasons("formal", "completed", 0, False, True, True, clean_contamination) == []',
      'diag = mod.evaluate_freeze_reasons("diagnostic", "completed", 0, False, True, True, clean_contamination)',
      'assert "run_mode_diagnostic" in diag',
      'hot_contamination = mod.build_contamination(hot, [], False, 30.0, 40.0)',
      'assert hot_contamination["detected"] is True',
      'formal_hot = mod.evaluate_freeze_reasons("formal", "completed", 0, False, True, True, hot_contamination)',
      'assert "contamination_detected" in formal_hot and "host_cpu_rolling_mean_above_threshold" in formal_hot',
      'stopped = mod.evaluate_freeze_reasons("formal", "stopped-memory-threshold", 124, True, True, True, clean_contamination)',
      'assert "supervisor_triggered_stop" in stopped and "non_zero_exit_code" in stopped',
      '# 3. formal preflight thresholds are fixed and strict.',
      'class Args:',
      '    run_mode = "formal"',
      'seq = {"phys": 15 * GIB, "commit": 20 * GIB}',
      'def fake_mem():',
      '    return {"totalPhysBytes": 64 * GIB, "availPhysBytes": seq["phys"], "totalPageFileBytes": 128 * GIB, "availPageFileBytes": seq["commit"], "memoryLoadPct": 1.0}',
      'mod.memory_snapshot = fake_mem',
      'assert mod.run_preflight(Args())["passed"] is False  # equal to the boundary is not enough',
      'seq["phys"] = 15 * GIB + 1',
      'assert mod.run_preflight(Args())["passed"] is False',
      'seq["commit"] = 20 * GIB + 1',
      'assert mod.run_preflight(Args())["passed"] is True',
      'class DiagArgs:',
      '    run_mode = "diagnostic"',
      'seq["phys"] = 1 * GIB; seq["commit"] = 1 * GIB',
      'assert mod.run_preflight(DiagArgs())["passed"] is True',
'# 3b. formal runs must use the fixed contamination rule; relaxations are refused.',
'class RuleArgs:',
'    run_mode = "formal"',
'    contamination_window_seconds = 30.0',
'    contamination_cpu_mean_pct = 40.0',
'assert mod.formal_contamination_override_reason(RuleArgs()) is None',
'RuleArgs.contamination_cpu_mean_pct = 99.0',
'assert "refused" in mod.formal_contamination_override_reason(RuleArgs())',
'RuleArgs.contamination_cpu_mean_pct = 40.0',
'RuleArgs.contamination_window_seconds = 2.0',
'assert "refused" in mod.formal_contamination_override_reason(RuleArgs())',
'class DiagRuleArgs:',
'    run_mode = "diagnostic"',
'    contamination_window_seconds = 2.0',
'    contamination_cpu_mean_pct = 99.0',
'assert mod.formal_contamination_override_reason(DiagRuleArgs()) is None',
      'assert mod.build_contamination([], [], False, 30.0, 40.0)["rule"]["fixed"] is True',
      'assert mod.build_contamination([], [], False, 2.0, 99.0)["rule"]["fixed"] is False',
      '# 3c. unavailable CPU samples produce a formal freeze reason; JSON forbids NaN.',
      'assert "host_cpu_sample_unavailable" in mod.evaluate_freeze_reasons("formal", "completed", 0, False, True, True, clean_contamination, 1)',
      'assert "host_cpu_sample_unavailable" not in mod.evaluate_freeze_reasons("formal", "completed", 0, False, True, True, clean_contamination)',
      'tmp_json = pathlib.Path(tempfile.mkdtemp(prefix="aap-okr-json-"))',
      'try:',
      '    try:',
      '        mod.write_json_atomic(tmp_json / "nan.json", {"x": float("nan")})',
      '        raise AssertionError("NaN must not be serialized")',
      '    except ValueError:',
      '        pass',
      '    assert mod.finite_or_none(float("nan")) is None and mod.finite_or_none(float("inf")) is None and mod.finite_or_none("2.5") == 2.5',
      '    for bad in (["--prefix", "x", "--contamination-cpu-mean-pct", "nan"], ["--prefix", "x", "--contamination-window-seconds", "inf"]):',
      '        try:',
      '            mod.parse_args(bad)',
      '            raise AssertionError("non-finite params must be rejected")',
      '        except SystemExit as exc:',
      '            assert exc.code == 2, exc',
      'finally:',
      '    shutil.rmtree(tmp_json, ignore_errors=True)',
      '# 4. detach readiness with synthetic files (no WMI).',
      'tmp = pathlib.Path(tempfile.mkdtemp(prefix="aap-okr-ready-"))',
      'try:',
      '    pid_path = tmp / "x.supervisor.pid.txt"',
      '    mon_path = tmp / "x.monitor.json"',
      '    exit_path = tmp / "x.exitcode.txt"',
      '    pid_path.write_text("4242\\n")',
      '    mon_path.write_text(json.dumps({"supervisorPid": 4242, "jobObjectAttached": True, "childPid": 99, "status": "running"}))',
      '    ok = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.5, poll_interval=0.01, alive_check=lambda pid: True, sleep=time.sleep)',
      '    assert ok["ready"] is True and ok["childPid"] == 99, ok',
      '    mon_path.write_text(json.dumps({"supervisorPid": 4242, "jobObjectAttached": False, "childPid": None, "status": "running"}))',
      '    died = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.5, poll_interval=0.01, alive_check=lambda pid: False, sleep=time.sleep)',
      '    assert died["ready"] is False and "exited before becoming ready" in died["reason"], died',
      '    mon_path.write_text(json.dumps({"supervisorPid": 4242, "jobObjectAttached": False, "childPid": None, "status": "preflight-failed"}))',
      '    pre = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.5, poll_interval=0.01, alive_check=lambda pid: True, sleep=time.sleep)',
      '    assert pre["ready"] is False and "preflight" in pre["reason"], pre',
      '    mon_path.write_text(json.dumps({"supervisorPid": 4242, "jobObjectAttached": False, "childPid": None, "status": "formal-contamination-rule-refused"}))',
      '    refused = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.5, poll_interval=0.01, alive_check=lambda pid: True, sleep=time.sleep)',
      '    assert refused["ready"] is False and refused.get("refused") is True and refused.get("exitCode") == 4, refused',
      '    dead_refused = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.5, poll_interval=0.01, alive_check=lambda pid: False, sleep=time.sleep)',
      '    assert dead_refused["ready"] is False and dead_refused.get("refused") is True and dead_refused.get("exitCode") == 4, dead_refused',
      '    tick = {"n": 0.0}',
      '    def fake_mono():',
      '        tick["n"] += 0.1',
      '        return tick["n"]',
      '    mon_path.write_text(json.dumps({"supervisorPid": 4242, "jobObjectAttached": False, "childPid": None, "status": "running"}))',
      '    slow = mod.wait_for_detach_ready(4242, pid_path, mon_path, exit_path, 0.2, poll_interval=0.01, alive_check=lambda pid: True, monotonic=fake_mono, sleep=lambda _: None)',
      '    assert slow["ready"] is False and "timed out" in slow["reason"], slow',
      'finally:',
      '    shutil.rmtree(tmp, ignore_errors=True)',
      '# 5. CPU sampling: warm-up consumes a delta, a delta-less read retries, stuck counters yield None.',
      'reads = {"n": 0}',
      'def stuck_then_advancing():',
      '    reads["n"] += 1',
      '    if reads["n"] <= 2:',
      '        return (1_000_000, 1_000_000, 0)',
      '    total = 1_000_000 * reads["n"]',
      '    return (total - total // 10, total, 0)',
      'mod.system_cpu_times = stuck_then_advancing',
      'baseline = mod.system_cpu_times()',
      'warmed = mod.warm_up_cpu_counters(baseline, retry_limit=5, retry_interval=0.0, sleep=lambda _: None)',
      'assert mod.cpu_delta(baseline, warmed)[1] > 0',
      'busy, _ = mod.read_host_cpu_busy_pct(warmed, retry_limit=5, retry_interval=0.0, sleep=lambda _: None)',
      'assert busy is not None and 0.0 <= busy <= 100.0, busy',
      'stuck_reads = {"n": 0}',
      'def stuck():',
      '    stuck_reads["n"] += 1',
      '    return (1_000_000, 1_000_000, 0)',
      'mod.system_cpu_times = stuck',
      'assert mod.read_host_cpu_busy_pct((1_000_000, 1_000_000, 0), retry_limit=3, retry_interval=0.0, sleep=lambda _: None)[0] is None',
      'assert stuck_reads["n"] == 4, stuck_reads  # one read plus three bounded retries',
      'print("supervisor-helpers-ok")',
    ].join('\n'), 'utf8');
    const python = process.env.AAP_PERF_TEST_PYTHON || 'python';
    const supervisorPath = join(process.cwd(), 'scripts', 'okr-perf-supervisor.py');
    const run = await runCommand(python, ['-B', checker, supervisorPath], { env: { ...process.env, PYTHONDONTWRITEBYTECODE: '1' } });
    assert.equal(run.code, 0, `stdout=${run.stdout}\nstderr=${run.stderr}`);
    assert.match(run.stdout, /supervisor-helpers-ok/);
  } finally {
    await rm(root, { recursive: true, force: true, maxRetries: 5, retryDelay: 50 });
  }
});
