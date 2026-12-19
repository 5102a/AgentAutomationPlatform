import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { mkdtemp, mkdir, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';

const moduleUrl = new URL('../scripts/okr-perf-baseline.mjs', import.meta.url).href;

type Snapshot = {
  rssBytes: number;
  cpuTimeMs: number;
  processCount: number;
  pids: number[];
  treePids: number[];
  excludedProcessCount: number;
  unavailableProcessCount: number;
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
