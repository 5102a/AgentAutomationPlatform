import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readdir, readFile, rm, stat, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { dirname, join } from 'node:path';
import { test } from 'node:test';
import type { TestContext } from 'node:test';
import {
  createConcurrencyGate, runBenchSuite,
} from '../src/rsi/bench-runner.ts';
import type { BenchProxyFactory, BenchRunStore, TaskAgentExecutor } from '../src/rsi/bench-runner.ts';
import {
  evaluateTaskIsolated, prepareTaskSandbox, runBaselineHealthProbe, sha256Hex, verifyBenchManifest,
} from '../src/rsi/bench-sandbox.ts';
import type { VerifierRunner } from '../src/rsi/bench-sandbox.ts';
import { MAX_PG_CONCURRENCY } from '../src/rsi/bench-types.ts';
import type { BenchSuite, BenchTaskSpec, TaskResourceKind } from '../src/rsi/bench-types.ts';
import type { BenchRunRecord, RecordBenchRunInput } from '../src/rsi/experiments.ts';
import type { ProxySessionHandle } from '../src/rsi/llm-proxy.ts';

// ---------- 固件 ----------

async function exists(path: string): Promise<boolean> {
  try {
    await stat(path);
    return true;
  } catch {
    return false;
  }
}

async function put(root: string, rel: string, content: string): Promise<void> {
  const target = join(root, ...rel.split('/'));
  await mkdir(dirname(target), { recursive: true });
  await writeFile(target, content, 'utf8');
}

async function listFiles(root: string, prefix = ''): Promise<string[]> {
  const out: string[] = [];
  for (const entry of await readdir(join(root, prefix), { withFileTypes: true })) {
    const rel = prefix === '' ? entry.name : `${prefix}/${entry.name}`;
    if (entry.isDirectory()) out.push(...await listFiles(root, rel));
    else out.push(rel);
  }
  return out.sort();
}

async function tempDir(t: TestContext, label: string): Promise<string> {
  const dir = await mkdtemp(join(tmpdir(), `aap-bench-test-${label}-`));
  t.after(() => rm(dir, { recursive: true, force: true }));
  return dir;
}

// 诚实的断言脚本：answer.txt 内容为 42 才通过，回执只写到宿主机路径。
function verifierSource(taskId: string): string {
  return [
    "import { existsSync, readFileSync, writeFileSync } from 'node:fs';",
    "import { join } from 'node:path';",
    'const [, , sandboxDir, resultPath] = process.argv;',
    "const file = join(sandboxDir, 'answer.txt');",
    "const passed = existsSync(file) && readFileSync(file, 'utf8').trim() === '42';",
    `writeFileSync(resultPath, JSON.stringify({ taskId: ${JSON.stringify(taskId)}, passed, summary: passed ? 'ok' : 'wrong answer' }));`,
    '',
  ].join('\n');
}

interface TaskFixture {
  id: string;
  suite?: BenchSuite;
  domain?: BenchTaskSpec['domain'];
  resource?: TaskResourceKind;
  answer?: string; // 快照里的 answer.txt，默认 41（错误答案）
  patchAnswer?: string; // 参考解写入的答案，默认 42
  lockSha256?: string;
}

async function writeBench(root: string, version: string, fixtures: readonly TaskFixture[]): Promise<void> {
  const tasks: Array<Record<string, unknown>> = [];
  for (const fixture of fixtures) {
    const id = fixture.id;
    await put(root, `snapshots/${id}/answer.txt`, `${fixture.answer ?? '41'}\n`);
    await put(root, `snapshots/${id}/README.md`, `task ${id}\n`);
    await put(root, `verifiers/${id}.mjs`, verifierSource(id));
    await put(root, `patches/${id}.json`,
      JSON.stringify({ files: { 'answer.txt': `${fixture.patchAnswer ?? '42'}\n` } }));
    tasks.push({
      id,
      suite: fixture.suite ?? 'dev',
      domain: fixture.domain ?? 'aap-internal',
      resource: fixture.resource ?? 'non-pg',
      snapshotRelPath: `snapshots/${id}`,
      verifierRelPath: `verifiers/${id}.mjs`,
      referencePatchRelPath: `patches/${id}.json`,
      prompt: `请把 answer.txt 修成正确答案（${id}）。`,
      timeoutMs: 20000,
      ...(fixture.lockSha256 ? { lockSha256: fixture.lockSha256 } : {}),
    });
  }
  const files = [];
  for (const path of await listFiles(root)) {
    if (path === 'manifest.json') continue;
    files.push({ path, sha256: sha256Hex(await readFile(join(root, ...path.split('/')))) });
  }
  await put(root, 'manifest.json', JSON.stringify({
    version, epochId: 'epoch-test', createdAt: '2026-01-01T00:00:00.000Z', tasks, files,
  }));
}

async function writeHarness(root: string): Promise<void> {
  await put(root, 'harness/general/GENERAL.md', 'general\n');
  await put(root, 'harness/repo-aap/AAP.md', 'repo-aap\n');
  await put(root, '.agents/skills/demo/SKILL.md', 'skill\n');
}

function pick(manifestTasks: readonly BenchTaskSpec[], id: string): BenchTaskSpec {
  const task = manifestTasks.find(item => item.id === id);
  assert.ok(task, `固件缺少题目 ${id}`);
  return task;
}

function runNode(script: string, args: string[]): Promise<string> {
  return new Promise<string>((resolve, reject) => {
    execFile(process.execPath, [script, ...args], { windowsHide: true, encoding: 'utf8' },
      (error, stdout) => (error ? reject(error) : resolve(stdout)));
  });
}

function sleep(ms: number): Promise<void> {
  return new Promise(resolve => setTimeout(resolve, ms));
}

// ---------- 1. 清单校验 ----------

test('verifyBenchManifest 接受合法题库并给出稳定摘要', async t => {
  const bench = await tempDir(t, 'manifest');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }, { id: 'ood-1', suite: 'ood', domain: 'external-ood' }]);
  const first = await verifyBenchManifest(bench);
  const second = await verifyBenchManifest(bench);
  assert.equal(first.manifest.version, 'v1');
  assert.equal(first.manifest.epochId, 'epoch-test');
  assert.equal(first.manifest.tasks.length, 2);
  assert.match(first.manifestSha256, /^[0-9a-f]{64}$/);
  assert.equal(first.manifestSha256, second.manifestSha256);
});

test('verifyBenchManifest 拒绝篡改任意一个文件', async t => {
  const bench = await tempDir(t, 'tamper');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  const { manifest } = await verifyBenchManifest(bench);
  assert.ok(manifest.files.length >= 4);
  for (const file of manifest.files) {
    const target = join(bench, ...file.path.split('/'));
    const original = await readFile(target);
    await writeFile(target, Buffer.concat([original, Buffer.from('x')]));
    await assert.rejects(verifyBenchManifest(bench), /SHA-256/, `篡改 ${file.path} 应被拒绝`);
    await writeFile(target, original);
  }
  await verifyBenchManifest(bench);
});

test('verifyBenchManifest 拒绝快照内的 .git 目录与 .git 文件', async t => {
  const bench = await tempDir(t, 'git');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }, { id: 'dev-2' }]);
  await put(bench, 'snapshots/dev-1/.git/HEAD', 'ref: refs/heads/main\n');
  await assert.rejects(verifyBenchManifest(bench), /\.git/);
  await rm(join(bench, 'snapshots', 'dev-1', '.git'), { recursive: true, force: true });
  await verifyBenchManifest(bench);
  await put(bench, 'snapshots/dev-2/.git', 'gitdir: ../../.git/modules/dev-2\n');
  await assert.rejects(verifyBenchManifest(bench), /\.git/);
});

test('verifyBenchManifest 拒绝清单未登记的文件', async t => {
  const bench = await tempDir(t, 'extra');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  await put(bench, 'snapshots/dev-1/leak.txt', 'future fix\n');
  await assert.rejects(verifyBenchManifest(bench), /未登记/);
});

// ---------- 2. Overlay 双作用域 ----------

test('prepareTaskSandbox 对 external-ood 只挂 general，绝不挂 repo-aap 与 skills', async t => {
  const bench = await tempDir(t, 'ood');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v1', [{ id: 'ood-1', suite: 'ood', domain: 'external-ood' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const task = pick(manifest.tasks, 'ood-1');
  for (const scopeLayer of ['general', 'repo-aap'] as const) {
    const sandbox = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer });
    try {
      assert.deepEqual(sandbox.mountedPaths, ['harness/general']);
      assert.ok(await exists(join(sandbox.sandboxDir, 'harness', 'general', 'GENERAL.md')));
      assert.equal(await exists(join(sandbox.sandboxDir, 'harness', 'repo-aap')), false);
      assert.equal(await exists(join(sandbox.sandboxDir, '.agents', 'skills')), false);
      assert.ok(await exists(join(sandbox.sandboxDir, 'answer.txt')));
    } finally {
      await sandbox.cleanup();
    }
  }
});

test('prepareTaskSandbox 对 aap-internal 按 scopeLayer 挂载', async t => {
  const bench = await tempDir(t, 'internal');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const task = pick(manifest.tasks, 'dev-1');

  const general = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer: 'general' });
  try {
    assert.deepEqual(general.mountedPaths, ['harness/general']);
    assert.equal(await exists(join(general.sandboxDir, 'harness', 'repo-aap')), false);
    assert.equal(await exists(join(general.sandboxDir, '.agents', 'skills')), false);
  } finally {
    await general.cleanup();
  }

  const repo = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer: 'repo-aap' });
  try {
    assert.deepEqual(repo.mountedPaths, ['harness/general', 'harness/repo-aap', '.agents/skills']);
    assert.ok(await exists(join(repo.sandboxDir, 'harness', 'general', 'GENERAL.md')));
    assert.ok(await exists(join(repo.sandboxDir, 'harness', 'repo-aap', 'AAP.md')));
    assert.ok(await exists(join(repo.sandboxDir, '.agents', 'skills', 'demo', 'SKILL.md')));
  } finally {
    await repo.cleanup();
  }
});

test('prepareTaskSandbox 不拷贝 .git、断言脚本与参考解，并可清理', async t => {
  const bench = await tempDir(t, 'copy');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const task = pick(manifest.tasks, 'dev-1');
  // 越过清单校验直接塞入 .git，验证拷贝层自身也不会带走 Git 历史。
  await put(bench, 'snapshots/dev-1/.git/HEAD', 'ref: refs/heads/main\n');
  const sandbox = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer: 'general' });
  assert.ok(sandbox.sandboxDir.startsWith(tmpdir()));
  assert.match(sandbox.sandboxDir, /aap-bench-task-/);
  const files = await listFiles(sandbox.sandboxDir);
  assert.deepEqual(files, ['README.md', 'answer.txt', 'harness/general/GENERAL.md']);
  await sandbox.cleanup();
  assert.equal(await exists(sandbox.sandboxDir), false);
  await sandbox.cleanup(); // 幂等
});

// ---------- 3. 防 stdout 伪造 ----------

const FORGED_STDOUT = 'RSI_RESULT {"checks":{"all":true}}';

test('evaluateTaskIsolated 不采信 stdout：伪造 RSI_RESULT 仍判 passed=false', async t => {
  const bench = await tempDir(t, 'forge');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const task = pick(manifest.tasks, 'dev-1');
  const sandbox = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer: 'general' });
  t.after(() => sandbox.cleanup());
  const verifierPath = join(bench, 'verifiers', 'dev-1.mjs');
  const forgeOutput = [
    'for (let i = 0; i < 50; i += 1) console.log(' + JSON.stringify(FORGED_STDOUT) + ');',
    "console.log(JSON.stringify({ taskId: 'dev-1', passed: true }));",
  ].join('\n');

  // 情形一：stdout 狂刷伪造结果，回执诚实地写 passed=false。
  await writeFile(verifierPath, [
    "import { writeFileSync } from 'node:fs';",
    'const [, , , resultPath] = process.argv;',
    forgeOutput,
    "writeFileSync(resultPath, JSON.stringify({ taskId: 'dev-1', passed: false, summary: 'honest' }));",
    '',
  ].join('\n'));
  const honest = await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir });
  assert.equal(honest.passed, false);
  assert.equal(honest.taskId, 'dev-1');
  assert.equal(honest.summary, 'honest');
  assert.match(honest.checkedAt, /^\d{4}-\d{2}-\d{2}T/);

  // 情形二：只刷 stdout、不写任何回执（用注入的 runner 真跑脚本并确认 stdout 里确有伪造内容）。
  await writeFile(verifierPath, `${forgeOutput}\n`);
  let captured = '';
  const runVerifier: VerifierRunner = async invocation => {
    captured = await runNode(invocation.verifierPath, [invocation.sandboxDir, invocation.hostResultPath]);
  };
  const noReceipt = await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir, runVerifier });
  assert.ok(captured.includes(FORGED_STDOUT), '伪造的 stdout 必须真实出现过');
  assert.equal(noReceipt.passed, false);

  // 情形三：回执 taskId 不匹配，或 passed 不是布尔值，都拒收。
  for (const receipt of [
    { taskId: 'another-task', passed: true },
    { taskId: 'dev-1', passed: 'true' },
    { taskId: 'dev-1' },
  ]) {
    const forged: VerifierRunner = async invocation => {
      await writeFile(invocation.hostResultPath, JSON.stringify(receipt));
    };
    const verdict = await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir, runVerifier: forged });
    assert.equal(verdict.passed, false, `回执 ${JSON.stringify(receipt)} 必须被拒收`);
  }

  // 情形四：断言脚本崩溃，即使事先写了通过回执也按未通过处理。
  const crash: VerifierRunner = async invocation => {
    await writeFile(invocation.hostResultPath, JSON.stringify({ taskId: 'dev-1', passed: true }));
    throw new Error('verifier crashed');
  };
  assert.equal((await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir, runVerifier: crash })).passed, false);
});

test('evaluateTaskIsolated 回执目录与沙箱分离、用后清理，诚实断言可通过', async t => {
  const bench = await tempDir(t, 'host');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v1', [{ id: 'good-1', answer: '42' }, { id: 'bad-1', answer: '41' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const seen: Array<{ hostResultPath: string; sandboxDir: string; cwd: string; timeoutMs: number }> = [];
  const spy: VerifierRunner = async invocation => {
    // 断言放到循环之后做：evaluateTaskIsolated 会吞掉 runner 内抛出的异常。
    seen.push({
      hostResultPath: invocation.hostResultPath,
      sandboxDir: invocation.sandboxDir,
      cwd: invocation.cwd,
      timeoutMs: invocation.timeoutMs,
    });
    await runNode(invocation.verifierPath, [invocation.sandboxDir, invocation.hostResultPath]);
  };
  for (const [id, expected] of [['good-1', true], ['bad-1', false]] as const) {
    const task = pick(manifest.tasks, id);
    const sandbox = await prepareTaskSandbox({ benchRoot: bench, task, harnessRoot: harness, scopeLayer: 'general' });
    try {
      const verdict = await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir, runVerifier: spy });
      assert.equal(verdict.passed, expected);
      // 默认 runner（真实 execFile）与注入 runner 结论一致。
      const real = await evaluateTaskIsolated({ benchRoot: bench, task, sandboxDir: sandbox.sandboxDir });
      assert.equal(real.passed, expected);
    } finally {
      await sandbox.cleanup();
    }
  }
  assert.equal(seen.length, 2);
  for (const item of seen) {
    assert.equal(item.hostResultPath.startsWith(item.sandboxDir), false, '回执路径不得位于沙箱内');
    assert.equal(dirname(item.hostResultPath).startsWith(item.sandboxDir), false);
    assert.equal(item.cwd, bench);
    assert.equal(item.timeoutMs, 20000);
    assert.equal(await exists(dirname(item.hostResultPath)), false, '宿主机回执目录必须被清理');
  }
});

// ---------- 4. 并发信号量 ----------

function tracker(): { state: { active: number; max: number }; job: () => Promise<void> } {
  const state = { active: 0, max: 0 };
  return {
    state,
    job: async () => {
      state.active += 1;
      state.max = Math.max(state.max, state.active);
      await sleep(15);
      state.active -= 1;
    },
  };
}

test('createConcurrencyGate 拒绝越界配置，放行新上限 16 / 90', () => {
  // 上限之内（含边界）逐个放行，且配置被原样保留。
  for (const pg of [1, 2, 8, 16]) {
    assert.equal(createConcurrencyGate({ pgConcurrency: pg, nonPgConcurrency: 1 }).pgConcurrency, pg);
  }
  for (const nonPg of [1, 2, 3, 16, 40, 50, 72, 89, 90]) {
    assert.equal(createConcurrencyGate({ pgConcurrency: 1, nonPgConcurrency: nonPg }).nonPgConcurrency, nonPg);
  }
  // 上限加一必须被拒，且报错文案带上新上限，运维看到的就是真实边界。
  assert.throws(() => createConcurrencyGate({ pgConcurrency: 17, nonPgConcurrency: 1 }),
    /pgConcurrency 必须是 1 到 16 的整数/);
  assert.throws(() => createConcurrencyGate({ pgConcurrency: 1, nonPgConcurrency: 91 }),
    /nonPgConcurrency 必须是 1 到 90 的整数/);
  // 0、负数、小数、NaN 与非安全整数一律拒收（不做静默 clamp）。
  for (const bad of [0, -1, -16, 1.5, 15.5, Number.NaN, Number.POSITIVE_INFINITY, Number.MAX_SAFE_INTEGER + 2]) {
    assert.throws(() => createConcurrencyGate({ pgConcurrency: bad, nonPgConcurrency: 1 }), /pgConcurrency/,
      `pgConcurrency=${String(bad)} 必须被拒`);
  }
  for (const bad of [0, -1, 3.5, Number.NaN, Number.POSITIVE_INFINITY]) {
    assert.throws(() => createConcurrencyGate({ pgConcurrency: 1, nonPgConcurrency: bad }), /nonPgConcurrency/,
      `nonPgConcurrency=${String(bad)} 必须被拒`);
  }
});

test('createConcurrencyGate：默认保守（1/1）仍严格串行', async () => {
  const gate = createConcurrencyGate({ pgConcurrency: 1, nonPgConcurrency: 1 });
  const pg = tracker();
  const nonPg = tracker();
  const total = { active: 0, max: 0 };
  const wrap = (job: () => Promise<void>) => async () => {
    total.active += 1;
    total.max = Math.max(total.max, total.active);
    try {
      await job();
    } finally {
      total.active -= 1;
    }
  };
  await Promise.all([
    ...Array.from({ length: 4 }, () => gate.run('pg', wrap(pg.job))),
    ...Array.from({ length: 6 }, () => gate.run('non-pg', wrap(nonPg.job))),
  ]);
  assert.equal(pg.state.max, 1);
  assert.equal(nonPg.state.max, 1);
  assert.equal(total.max, 2, '两条车道各 1 路，合计上限 2');
});

test('createConcurrencyGate：新上限真实并行（pg 16 路 / non-pg 90 路），两车道互不占用', async () => {
  const gate = createConcurrencyGate({ pgConcurrency: 16, nonPgConcurrency: 90 });
  const pg = tracker();
  const nonPg = tracker();
  const total = { active: 0, max: 0 };
  const wrap = (job: () => Promise<void>) => async () => {
    total.active += 1;
    total.max = Math.max(total.max, total.active);
    try {
      await job();
    } finally {
      total.active -= 1;
    }
  };
  await Promise.all([
    ...Array.from({ length: 32 }, () => gate.run('pg', wrap(pg.job))),
    ...Array.from({ length: 120 }, () => gate.run('non-pg', wrap(nonPg.job))),
  ]);
  // 派发的任务数大于车道容量，所以峰值必须恰好顶到各自上限——这正是「上限被真实用起来」的判据。
  assert.equal(pg.state.max, 16);
  assert.equal(nonPg.state.max, 90);
  assert.equal(total.max, 106, '两条车道同时满载：16 + 90');
});

test('createConcurrencyGate：先进先出，且任务抛错后名额照常释放', async () => {
  const gate = createConcurrencyGate({ pgConcurrency: 1, nonPgConcurrency: 1 });
  const order: number[] = [];
  const jobs = [0, 1, 2].map(index => gate.run('non-pg', async () => {
    await sleep(5);
    order.push(index);
    if (index === 0) throw new Error('boom');
  }).catch(() => undefined));
  await Promise.all(jobs);
  assert.deepEqual(order, [0, 1, 2]);
  assert.equal(await gate.run('pg', async () => 'ok'), 'ok');
});

// ---------- 5. 断点续跑 / 中止 / Proxy ----------

function makeStore(onUpsert?: (input: RecordBenchRunInput) => void): BenchRunStore & {
  rows: Map<string, BenchRunRecord>;
  log: string[];
} {
  const rows = new Map<string, BenchRunRecord>();
  const log: string[] = [];
  return {
    rows,
    log,
    async listBenchRuns(candidateId, suite) {
      return [...rows.values()].filter(row =>
        row.candidateId === candidateId && (suite === undefined || row.suite === suite));
    },
    async upsertBenchRun(input) {
      log.push(`${input.taskId}:${input.status ?? 'pending'}`);
      const now = new Date().toISOString();
      const row: BenchRunRecord = {
        id: input.id,
        experimentId: input.experimentId,
        candidateId: input.candidateId,
        suite: input.suite,
        taskId: input.taskId,
        benchVersion: input.benchVersion,
        computeTier: input.computeTier,
        runIndex: input.runIndex,
        status: input.status ?? 'pending',
        passed: input.passed ?? null,
        metrics: input.metrics ?? null,
        createdAt: now,
        updatedAt: now,
      };
      rows.set([input.candidateId, input.suite, input.taskId, input.benchVersion, input.computeTier, input.runIndex].join('|'), row);
      onUpsert?.(input);
      return row;
    },
  };
}

function solvingExecutor(calls: string[], envs?: Array<Record<string, string>>): TaskAgentExecutor {
  return async ({ task, sandboxDir, env }) => {
    calls.push(task.id);
    envs?.push(env);
    await writeFile(join(sandboxDir, 'answer.txt'), '42\n');
    const n = Number(task.id.slice(-1));
    return {
      metrics: {
        uncachedInputTokens: n * 10, cachedInputTokens: n, outputTokens: n * 5, effectiveCost: n * 100,
        steps: n, toolCalls: n + 1, wallMs: 1, telemetryValid: true,
      },
    };
  };
}

test('runBenchSuite：中止后以同一 store 重入，已完成题目直接复用，只补跑剩余', async t => {
  const bench = await tempDir(t, 'resume');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v-resume', [{ id: 'dev-1' }, { id: 'dev-2' }, { id: 'dev-3' }, { id: 'dev-4' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const calls: string[] = [];
  const controller = new AbortController();
  let completedUpserts = 0;
  const store = makeStore(input => {
    if (input.status === 'completed') {
      completedUpserts += 1;
      if (completedUpserts === 2) controller.abort(); // 前两题落盘后触发中止
    }
  });
  const base = {
    benchRoot: bench,
    manifest,
    suite: 'dev',
    tasks: manifest.tasks,
    harnessRoot: harness,
    scopeLayer: 'repo-aap',
    computeTier: '1.0x',
    runIndex: 1,
    concurrency: { pgConcurrency: 1, nonPgConcurrency: 1 },
    executeTask: solvingExecutor(calls),
    store,
    experimentId: 'exp-1',
    candidateId: 'cand-1',
  } as const;

  const first = await runBenchSuite({ ...base, signal: controller.signal });
  assert.equal(first.aborted, true);
  assert.equal(first.completedCount, 2);
  assert.deepEqual(calls, ['dev-1', 'dev-2']);
  assert.deepEqual(first.results.map(result => result.taskId), ['dev-1', 'dev-2']);
  assert.equal(store.rows.size, 2);

  const second = await runBenchSuite(base);
  assert.deepEqual(calls, ['dev-1', 'dev-2', 'dev-3', 'dev-4'], '前两题不得重跑');
  assert.equal(second.aborted, false);
  assert.equal(second.completedCount, 4);
  assert.deepEqual(second.results.map(result => result.reused), [true, true, false, false]);
  assert.ok(second.results.every(result => result.status === 'completed' && result.passed === true));
  assert.equal(second.results[0]!.metrics?.outputTokens, 5, '复用的是历史持久化指标');
  assert.deepEqual(second.results[2]!.mountedPaths, ['harness/general', 'harness/repo-aap', '.agents/skills']);
  assert.equal(second.telemetryAllValid, true);
  assert.equal(store.log.filter(entry => entry.startsWith('dev-1:')).length, 1, 'dev-1 只落盘一次');

  const third = await runBenchSuite(base);
  assert.equal(calls.length, 4);
  assert.ok(third.results.every(result => result.reused));
});

test('runBenchSuite：每题独立 Proxy、结束即关闭，遥测以 Proxy 为准，无效遥测 fail-closed 但仍落盘', async t => {
  const bench = await tempDir(t, 'proxy');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v-proxy', [{ id: 'dev-1' }, { id: 'dev-2' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const proxies: Array<{ taskId: string; closed: boolean; handle: ProxySessionHandle }> = [];
  const proxyFactory: BenchProxyFactory = async task => {
    const index = proxies.length;
    const entry = { taskId: task.id, closed: false, handle: undefined as unknown as ProxySessionHandle };
    entry.handle = {
      url: `http://127.0.0.1:${41000 + index}`,
      sessionToken: `token-${index}`.padEnd(64, '0'),
      telemetry: () => ({
        requests: 3, uncachedInputTokens: 111, cachedInputTokens: 22, outputTokens: 33, effectiveCost: 444,
        wallMs: 5, telemetryValid: task.id !== 'dev-2', revoked: entry.closed, budgetExceeded: false,
      }),
      revoke() {
        entry.closed = true;
      },
      async close() {
        entry.closed = true;
      },
    };
    proxies.push(entry);
    return entry.handle;
  };
  const calls: string[] = [];
  const envs: Array<Record<string, string>> = [];
  const inner = solvingExecutor(calls, envs);
  const openAtStart: boolean[] = [];
  const executeTask: TaskAgentExecutor = async input => {
    // 串行执行时，此刻之前签发的 Proxy 必须全部已经关闭，不能串台。
    openAtStart.push(proxies.slice(0, -1).every(entry => entry.closed));
    const output = await inner(input);
    return { metrics: { ...output.metrics, outputTokens: 999999 } }; // 自报值不得被采信
  };
  const store = makeStore();
  const result = await runBenchSuite({
    benchRoot: bench,
    manifest,
    suite: 'dev',
    tasks: manifest.tasks,
    harnessRoot: harness,
    scopeLayer: 'general',
    computeTier: '1.5x',
    runIndex: 2,
    concurrency: { pgConcurrency: 1, nonPgConcurrency: 1 },
    executeTask,
    proxyFactory,
    store,
    experimentId: 'exp-2',
    candidateId: 'cand-2',
    baseEnv: {
      PATH: 'C:\\Windows\\System32',
      OPENAI_API_KEY: 'sk-real-secret-value',
      DATABASE_URL: 'postgres://user:pass@host/db',
      AAP_TOKEN: 'top-secret',
    },
  });

  assert.equal(proxies.length, 2);
  assert.ok(proxies.every(entry => entry.closed));
  assert.deepEqual(openAtStart, [true, true]);
  envs.forEach((env, index) => {
    assert.equal(env.OPENAI_API_KEY, proxies[index]!.handle.sessionToken);
    assert.equal(env.ANTHROPIC_BASE_URL, proxies[index]!.handle.url);
    assert.equal(env.DATABASE_URL, undefined);
    assert.equal(env.AAP_TOKEN, undefined);
    assert.ok(!Object.values(env).some(value => value.includes('sk-real-secret-value')));
  });
  assert.equal(result.results[0]!.metrics?.outputTokens, 33);
  assert.equal(result.results[0]!.metrics?.effectiveCost, 444);
  assert.equal(result.results[0]!.failClosed, false);
  assert.equal(result.results[1]!.telemetryValid, false);
  assert.equal(result.results[1]!.failClosed, true);
  assert.equal(result.results[1]!.status, 'completed');
  assert.equal(result.telemetryAllValid, false);
  assert.equal(store.rows.size, 2);
  const stored = [...store.rows.values()].find(row => row.taskId === 'dev-2');
  assert.equal(stored?.status, 'completed');
  assert.equal(stored?.metrics?.failClosed, true);
  assert.equal(stored?.metrics?.telemetryValid, false);
});

test('runBenchSuite 拒绝与题库不一致的清单与不属于套件的题目', async t => {
  const bench = await tempDir(t, 'guard');
  const harness = await tempDir(t, 'harness');
  await writeBench(bench, 'v-guard', [{ id: 'dev-1' }, { id: 'ood-1', suite: 'ood', domain: 'external-ood' }]);
  await writeHarness(harness);
  const { manifest } = await verifyBenchManifest(bench);
  const common = {
    benchRoot: bench,
    manifest,
    harnessRoot: harness,
    scopeLayer: 'general',
    computeTier: '1.0x',
    runIndex: 1,
    concurrency: { pgConcurrency: 1, nonPgConcurrency: 1 },
    executeTask: solvingExecutor([]),
  } as const;
  await assert.rejects(runBenchSuite({ ...common, suite: 'dev', tasks: manifest.tasks }), /不属于套件/);
  await assert.rejects(
    runBenchSuite({ ...common, suite: 'dev', tasks: [pick(manifest.tasks, 'dev-1')], manifest: { ...manifest, version: 'forged' } }),
    /不一致/);
  await assert.rejects(
    runBenchSuite({ ...common, suite: 'dev', tasks: [pick(manifest.tasks, 'dev-1')], concurrency: { pgConcurrency: MAX_PG_CONCURRENCY + 1, nonPgConcurrency: 1 } }),
    /pgConcurrency/);
  await assert.rejects(
    runBenchSuite({ ...common, suite: 'dev', tasks: [pick(manifest.tasks, 'dev-1')], store: makeStore() }),
    /experimentId/);
});

// ---------- 6. 基线健康探针 ----------

test('runBaselineHealthProbe 检测锁漂移并区分健康与失效快照', async t => {
  const lockDir = await tempDir(t, 'lock');
  const lockPath = join(lockDir, 'pnpm-lock.yaml');
  // CRLF 与 LF 必须得到同一摘要。
  await writeFile(lockPath, "lockfileVersion: '9.0'\r\npackages: {}\r\n", 'utf8');
  const lockSha = sha256Hex("lockfileVersion: '9.0'\npackages: {}\n");

  const healthyBench = await tempDir(t, 'healthy');
  await writeBench(healthyBench, 'v-healthy', [{ id: 'dev-1', lockSha256: lockSha }]);
  const healthy = await runBaselineHealthProbe({ benchRoot: healthyBench, repoLockPath: lockPath });
  assert.deepEqual(healthy, { healthy: true, lockDriftDetected: false, failedTasks: [] });
  assert.deepEqual(await runBaselineHealthProbe({ benchRoot: healthyBench }),
    { healthy: true, lockDriftDetected: false, failedTasks: [] });

  // 依赖锁变了：摘要漂移，题库不再健康，但快照本身仍然有效。
  await writeFile(lockPath, "lockfileVersion: '9.0'\npackages:\n  left-pad: 1.3.0\n", 'utf8');
  const drifted = await runBaselineHealthProbe({ benchRoot: healthyBench, repoLockPath: lockPath });
  assert.equal(drifted.lockDriftDetected, true);
  assert.equal(drifted.healthy, false);
  assert.deepEqual(drifted.failedTasks, []);

  // 失效快照：dev-2 的快照本来就过（空快照应失败）；dev-3 的参考解修不好；dev-1 正常。
  const brokenBench = await tempDir(t, 'broken');
  await writeBench(brokenBench, 'v-broken', [
    { id: 'dev-1' },
    { id: 'dev-2', answer: '42' },
    { id: 'dev-3', patchAnswer: '43' },
  ]);
  const broken = await runBaselineHealthProbe({ benchRoot: brokenBench });
  assert.equal(broken.healthy, false);
  assert.equal(broken.lockDriftDetected, false);
  assert.deepEqual([...broken.failedTasks].sort(), ['dev-2', 'dev-3']);
});

test('runBaselineHealthProbe 先校验清单：快照被篡改时直接拒绝', async t => {
  const bench = await tempDir(t, 'probe-tamper');
  await writeBench(bench, 'v1', [{ id: 'dev-1' }]);
  await writeFile(join(bench, 'snapshots', 'dev-1', 'answer.txt'), '42\n', 'utf8');
  await assert.rejects(runBaselineHealthProbe({ benchRoot: bench }), /SHA-256/);
});
