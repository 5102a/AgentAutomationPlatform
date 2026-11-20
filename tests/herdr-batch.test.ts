import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdtemp, mkdir, readFile, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  DEEPSEEK_MODEL, type RunCommand, type WorkOrder,
} from '../src/rsi/executor.ts';
import {
  createHerdrBatchExecutor, fixedHarnessArgv, HERDR_BATCH_MODEL, herdrBatchJobDir, herdrBatchJobId,
  herdrBatchReceiptPath, type HarnessArgvBuilder, type HerdrBatchConfig, type HerdrBatchJob,
} from '../src/rsi/herdr-batch.ts';

const order: WorkOrder = {
  id: 'aap-phase-03',
  stage: '05-aap-phase-03',
  title: 'AAP RSI 05-aap-phase-03 abcdef12',
  label: 'AAP RSI 05-aap-phase-03 abcdef12',
  cwd: resolve('work/05-aap-phase-03'),
  prompt: '只编辑指定文件；不要执行 Shell。',
};

const herdrProgram = resolve('bin/herdr.exe');
const pythonw = resolve('bin/pythonw.exe');
const siteScript = resolve('scripts/herdr-batch-site.py');
const programs = {
  'claude-code': resolve('bin/claude.exe'),
  codex: resolve('bin/codex.exe'),
  pi: resolve('bin/pi.exe'),
  omp: resolve('bin/omp.exe'),
};

const digest = (value: string) => createHash('sha256').update(value, 'utf8').digest('hex');

const snapshot = (workspaces: unknown[]) => JSON.stringify({
  result: { snapshot: { protocol: 22, workspaces, panes: [] } },
});

function recorder(answers: Array<(argv: readonly string[]) => string>) {
  const calls: string[][] = [];
  const run: RunCommand = async argv => {
    calls.push([...argv]);
    const answer = answers.shift();
    if (!answer) throw new Error('测试没有预置该命令的回复');
    return answer(argv);
  };
  return { run, calls };
}

async function jobsRoot(): Promise<string> {
  return mkdtemp(join(tmpdir(), 'aap-herdr-batch-'));
}

function config(root: string, run: RunCommand, extra: Partial<HerdrBatchConfig> = {}): HerdrBatchConfig {
  return {
    run,
    executable: herdrProgram,
    session: 'aap-rsi',
    pythonw,
    siteScript,
    jobsRoot: root,
    harness: 'pi',
    harnessArgv: fixedHarnessArgv(programs),
    env: { PYTHONPATH: 'inherited', AAP_RSI_TOKEN: 'secret-token' },
    ...extra,
  };
}

// Writes a durable job plus receipt exactly as the Node side and site hook would,
// without starting any process.
async function seed(
  root: string,
  receipt: Record<string, unknown> | undefined,
  overrides: Partial<HerdrBatchJob> = {},
): Promise<HerdrBatchJob> {
  const jobDir = herdrBatchJobDir(root, order);
  const jobId = herdrBatchJobId(order);
  const argv = [resolve('bin/pi.exe'), '--model', 'opendesign-go/deepseek-v4.1-flash', '--print', order.prompt];
  const job: HerdrBatchJob = {
    version: 1,
    jobId,
    workOrderId: order.id,
    stage: order.stage,
    title: order.title,
    label: order.label,
    workspaceLabel: `${order.label} ${jobId.slice(0, 8)}`,
    cwd: order.cwd,
    model: HERDR_BATCH_MODEL,
    provider: 'herdr-batch',
    launcher: pythonw,
    argv,
    argvHash: digest(JSON.stringify(argv)),
    createdAt: '2026-01-01T00:00:00.000Z',
    workspaceId: 'ws-1',
    ...overrides,
  };
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'args.json'), `${JSON.stringify(job, null, 2)}\n`);
  await writeFile(join(jobDir, 'job.state'), 'sent\n');
  if (receipt) await writeFile(herdrBatchReceiptPath(root, order), JSON.stringify(receipt));
  return job;
}

// Starts one job with a custom builder and returns the persisted wire record.
async function startWith(root: string, harnessArgv: HarnessArgvBuilder): Promise<HerdrBatchJob> {
  const label = `${order.label} ${herdrBatchJobId(order).slice(0, 8)}`;
  const scripted = recorder([
    () => 'ok',
    () => snapshot([{ workspace_id: 'ws-1', label }]),
  ]);
  const started = await createHerdrBatchExecutor(config(root, scripted.run, { harnessArgv }))
    .start(order, { harness: 'pi', model: DEEPSEEK_MODEL });
  assert.equal(started.status, 'started');
  return JSON.parse(await readFile(join(herdrBatchJobDir(root, order), 'args.json'), 'utf8')) as HerdrBatchJob;
}

const receiptFor = (job: HerdrBatchJob, status: string, extra: Record<string, unknown> = {}) => ({
  version: 1,
  jobId: job.jobId,
  workOrderId: job.workOrderId,
  stage: job.stage,
  label: job.label,
  cwd: job.cwd,
  model: job.model,
  argvHash: job.argvHash,
  status,
  startedAt: '2026-01-01T00:00:00.000Z',
  ...extra,
});

test('批处理派单只创建带稳定作业目录的 Herdr 工作区，argv 不含凭据', async () => {
  const root = await jobsRoot();
  const jobDir = herdrBatchJobDir(root, order);
  const label = `${order.label} ${herdrBatchJobId(order).slice(0, 8)}`;
  const scripted = recorder([
    () => 'ok',
    () => snapshot([{ workspace_id: 'ws-1', label }]),
  ]);
  const started = await createHerdrBatchExecutor(config(root, scripted.run))
    .start(order, { harness: 'pi', model: DEEPSEEK_MODEL });

  assert.equal(started.status, 'started');
  assert.equal(started.sessionId, 'ws-1');
  assert.equal(started.identity?.model, HERDR_BATCH_MODEL);
  assert.equal(started.identity?.workOrderId, order.id);

  const create = scripted.calls.find(argv => argv.includes('create'));
  if (!create) assert.fail('没有调用 workspace create');
  assert.equal(create[create.indexOf('--cwd') + 1], jobDir);
  assert.equal(create[create.indexOf('--label') + 1], label);
  assert.ok(create.includes('--no-focus'));
  // The verified pane gets exactly the two fixed env values, with the job dir as
  // PYTHONPATH; config.env and credentials are never forwarded to the pane.
  const envs = create.flatMap((arg, index) => arg === '--env' ? [create[index + 1]] : []);
  assert.deepEqual(envs, [`PYTHONPATH=${jobDir}`, 'PYTHONDONTWRITEBYTECODE=1']);
  // The verified batch path never starts an interactive agent or prompts a pane.
  assert.ok(!scripted.calls.some(argv => argv.includes('agent')));
  assert.ok(!scripted.calls.some(argv => argv.includes('prompt')));
  // No credential reaches the command line or the copied job metadata.
  assert.ok(!scripted.calls.flat().some(arg => arg.includes('secret-token')));
  const written = await readFile(join(jobDir, 'args.json'), 'utf8');
  assert.ok(!written.includes('secret-token'));
  const job = JSON.parse(written) as HerdrBatchJob;
  assert.deepEqual(job.argv,
    [programs.pi, '--model', 'opendesign-go/deepseek-v4.1-flash', '--print', order.prompt]);
  // The wire contract stores the bare model while the verified argv keeps the
  // provider-qualified form that the local Pi regression uses.
  assert.equal(job.model, HERDR_BATCH_MODEL);
  assert.equal(job.workspaceId, 'ws-1');
  // The trusted site script is copied into the isolated job directory.
  assert.equal(await readFile(join(jobDir, 'sitecustomize.py'), 'utf8'),
    await readFile(siteScript, 'utf8'));
});

test('重启只重放同一作业，不再创建或派发第二次', async () => {
  const root = await jobsRoot();
  const label = `${order.label} ${herdrBatchJobId(order).slice(0, 8)}`;
  const first = recorder([
    () => 'ok',
    () => snapshot([{ workspace_id: 'ws-1', label }]),
  ]);
  const started = await createHerdrBatchExecutor(config(root, first.run))
    .start(order, { harness: 'pi', model: DEEPSEEK_MODEL });
  assert.equal(started.status, 'started');

  const second = recorder([]);
  const replayed = await createHerdrBatchExecutor(config(root, second.run))
    .start(order, { harness: 'pi', model: DEEPSEEK_MODEL });
  assert.equal(replayed.status, 'reused');
  assert.equal(replayed.sessionId, 'ws-1');
  assert.equal(second.calls.length, 0);
});

test('旧回执、未知状态与已关闭工作区都按真实结果对账', async () => {
  const root = await jobsRoot();
  const job = await seed(root, undefined);
  const executor = createHerdrBatchExecutor(config(root, recorder([]).run));

  // A job that was sent but has no atomic receipt yet is unknown, never success.
  const pending = await executor.inspect({ ...order, sessionId: 'ws-1' });
  assert.equal(pending.status, 'unknown');
  assert.equal(pending.sessionId, 'ws-1');

  // The workspace is already closed; the old receipt is still the authority.
  await writeFile(herdrBatchReceiptPath(root, order),
    JSON.stringify(receiptFor(job, 'completed', { endedAt: '2026-01-01T00:01:00.000Z', exitCode: 0 })));
  const done = await executor.inspect({ ...order, sessionId: 'ws-1' });
  assert.equal(done.status, 'completed');
  assert.equal(done.identity?.model, HERDR_BATCH_MODEL);

  // A failed receipt keeps its real exit code; it is never promoted to completed.
  await writeFile(herdrBatchReceiptPath(root, order),
    JSON.stringify(receiptFor(job, 'failed', { exitCode: 3 })));
  const failed = await executor.inspect({ ...order, sessionId: 'ws-1' });
  assert.equal(failed.status, 'failed');

  // A completed status without a real exit code is not trusted.
  await writeFile(herdrBatchReceiptPath(root, order),
    JSON.stringify(receiptFor(job, 'completed')));
  assert.equal((await executor.inspect({ ...order, sessionId: 'ws-1' })).status, 'unknown');

  // An old receipt for a different argv is rejected instead of reused.
  await writeFile(herdrBatchReceiptPath(root, order),
    JSON.stringify(receiptFor(job, 'completed', { exitCode: 0, argvHash: digest('other') })));
  assert.equal((await executor.inspect({ ...order, sessionId: 'ws-1' })).status, 'unknown');
});

test('底层票据必须匹配稳定任务身份与路径', async () => {
  const root = await jobsRoot();
  const job = await seed(root, undefined);
  const executor = createHerdrBatchExecutor(config(root, recorder([]).run));
  // A different work order on the same path is not this job.
  const other = await executor.inspect({ ...order, id: 'aap-phase-02' });
  assert.equal(other.status, 'unknown');
  // A mismatch between the persisted workspace and the receipt is unknown.
  const jobDir = herdrBatchJobDir(root, order);
  await writeFile(join(jobDir, 'args.json'), JSON.stringify({ ...job, cwd: resolve('elsewhere') }));
  assert.equal((await executor.inspect({ ...order, sessionId: 'ws-1' })).status, 'unknown');
});

test('未确认子进程结束时不取消，已完成会话才关闭精确工作区', async () => {
  const root = await jobsRoot();
  const job = await seed(root, undefined);
  const runningReceipt = recorder([
    () => snapshot([{ workspace_id: 'ws-1', label: job.workspaceLabel }]),
  ]);
  const running = createHerdrBatchExecutor(config(root, runningReceipt.run));
  await writeFile(herdrBatchReceiptPath(root, order), JSON.stringify(receiptFor(job, 'running')));
  const unsupported = await running.cancel({ ...order, sessionId: 'ws-1' });
  assert.equal(unsupported.status, 'unsupported');
  assert.ok(!runningReceipt.calls.some(argv => argv.includes('close')));

  // Missing receipt is equally unverifiable.
  const noReceipt = createHerdrBatchExecutor(config(root, recorder([]).run));
  await writeFile(herdrBatchReceiptPath(root, order), JSON.stringify(receiptFor(job, 'running')));
  assert.equal((await noReceipt.cancel({ ...order, sessionId: 'ws-1' })).status, 'unsupported');

  await writeFile(herdrBatchReceiptPath(root, order),
    JSON.stringify(receiptFor(job, 'completed', { exitCode: 0 })));
  const present = recorder([
    () => snapshot([{ workspace_id: 'ws-1', label: job.workspaceLabel }]),
    () => 'ok',
    () => snapshot([]),
  ]);
  const cancelled = await createHerdrBatchExecutor(config(root, present.run))
    .cancel({ ...order, sessionId: 'ws-1' });
  assert.deepEqual(cancelled, { status: 'cancelled', sessionId: 'ws-1' });
  assert.ok(present.calls.some(argv => argv.includes('close') && argv.includes('ws-1')));

  // Already closed workspaces report unsupported instead of a fake cancellation.
  const gone = recorder([() => snapshot([])]);
  assert.equal((await createHerdrBatchExecutor(config(root, gone.run))
    .cancel({ ...order, sessionId: 'ws-1' })).status, 'unsupported');

  // A workspace with the same id but another label is never closed.
  const mismatch = recorder([
    () => snapshot([{ workspace_id: 'ws-1', label: 'other' }]),
  ]);
  assert.equal((await createHerdrBatchExecutor(config(root, mismatch.run))
    .cancel({ ...order, sessionId: 'ws-1' })).status, 'unsupported');
  assert.ok(!mismatch.calls.some(argv => argv.includes('close')));
});

test('批处理适配器只接受固定 harness 与唯一模型参数', async () => {
  const root = await jobsRoot();
  assert.throws(() => createHerdrBatchExecutor(config(root, async () => '', { model: 'gpt-5' })),
    /deepseek-v4\.1-flash/);
  const executor = createHerdrBatchExecutor(config(root, async () => ''));
  await assert.rejects(executor.start(order, { harness: 'codex', model: DEEPSEEK_MODEL }), /不符/);
  // A builder cannot slip in a non-absolute program.
  const relative = createHerdrBatchExecutor(config(root, async () => '', {
    harnessArgv: () => ['pi', '--model', DEEPSEEK_MODEL, '--print', order.prompt],
  }));
  await assert.rejects(relative.start(order, { harness: 'pi', model: DEEPSEEK_MODEL }), /绝对/);

  // A second --model, an unknown provider, a model switch, a missing model and a
  // rewritten prompt all fail before any workspace is created.
  const rejectedArgv: ReadonlyArray<readonly string[]> = [
    [programs.pi, '--model', DEEPSEEK_MODEL, '--model', 'opendesign-go/deepseek-v4.1-flash',
      '--print', order.prompt],
    [programs.pi, '--model', 'openai/deepseek-v4.1-flash', '--print', order.prompt],
    [programs.pi, '--model', 'gpt-5', '--print', order.prompt],
    [programs.pi, '--print', order.prompt],
    [programs.pi, '--model', DEEPSEEK_MODEL, '--print', 'other prompt'],
  ];
  for (const argv of rejectedArgv) {
    const rejected = createHerdrBatchExecutor(config(await jobsRoot(), async () => '', {
      harnessArgv: () => argv,
    }));
    await assert.rejects(rejected.start(order, { harness: 'pi', model: DEEPSEEK_MODEL }),
      /--model|prompt|deepseek-v4\.1-flash/);
  }

  // Proven local argv: both the bare and the opendesign-go/ form are accepted.
  const bare = await startWith(await jobsRoot(),
    () => [programs.pi, '--model', HERDR_BATCH_MODEL, '--print', order.prompt]);
  assert.equal(bare.model, HERDR_BATCH_MODEL);
  assert.deepEqual(bare.argv, [programs.pi, '--model', HERDR_BATCH_MODEL, '--print', order.prompt]);

  const equals = await startWith(await jobsRoot(),
    () => [programs.pi, `--model=${DEEPSEEK_MODEL}`, '--print', order.prompt]);
  assert.equal(equals.model, HERDR_BATCH_MODEL);

  // The fixed runner prefix stays two absolute argv elements, never one string.
  const runner = await startWith(await jobsRoot(),
    () => [resolve('bin/node.exe'), resolve('bin/pi/cli.js'),
      '--model', DEEPSEEK_MODEL, '--print', order.prompt]);
  assert.equal(runner.model, HERDR_BATCH_MODEL);
  assert.deepEqual(runner.argv.slice(0, 2), [resolve('bin/node.exe'), resolve('bin/pi/cli.js')]);

  assert.throws(() => fixedHarnessArgv({ ...programs, pi: 'pi' })({ harness: 'pi', model: DEEPSEEK_MODEL }, 'p'),
    /绝对/);
});

test('未发送前的原子创建锁阻止并发重复建单', async () => {
  const root = await jobsRoot();
  const jobDir = herdrBatchJobDir(root, order);
  await mkdir(jobDir, { recursive: true });
  await writeFile(join(jobDir, 'create.lock'), String(process.pid));
  const { run, calls } = recorder([]);
  const receipt = await createHerdrBatchExecutor(config(root, run))
    .start(order, { harness: 'pi', model: DEEPSEEK_MODEL });
  assert.equal(receipt.status, 'unknown');
  assert.equal(calls.length, 0);
});
