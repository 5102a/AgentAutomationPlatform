import assert from 'node:assert/strict';
import { resolve } from 'node:path';
import { test } from 'node:test';
import {
  DEEPSEEK_MODEL, DEFAULT_T3_EFFORT, SUPPORTED_HARNESSES, T3_EFFORT_TIERS, assertHarness,
  createLocalExecutor, createT3Executor, harnessCommand, matchesWorkOrder, reconcileSession,
  telemetryState, type ExecutionIdentity, type RunCommand, type WorkOrder,
} from '../src/execution/t3-executor.ts';

const order: WorkOrder = {
  id: 'aap-phase-03',
  stage: '05-aap-phase-03',
  title: 'AAP RSI 05-aap-phase-03 abcdef12',
  label: 'AAP RSI 05-aap-phase-03 abcdef12',
  cwd: resolve('work/05-aap-phase-03'),
  prompt: '只编辑指定文件；不要执行 Shell。',
};

const t3Program = resolve('bin/t3.exe');

const identity = (overrides: Partial<ExecutionIdentity> = {}): ExecutionIdentity => ({
  workOrderId: order.id,
  stage: order.stage,
  title: order.title,
  label: order.label,
  sessionId: 'thread-1',
  model: DEEPSEEK_MODEL,
  provider: 'claude-code-t3',
  ...overrides,
});

// Records every argv call and answers from a small scripted table.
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

test('工作单身份必须同时匹配工作单、阶段和标签', () => {
  assert.equal(matchesWorkOrder(identity(), order), true);
  assert.equal(matchesWorkOrder(identity({ workOrderId: 'aap-phase-02' }), order), false);
  assert.equal(matchesWorkOrder(identity({ stage: '04-aap-phase-02' }), order), false);
  assert.equal(matchesWorkOrder(identity({ label: 'other' }), order), false);
  assert.equal(matchesWorkOrder(undefined, order), false);
});

test('本地 harness 白名单只接受显式 DeepSeek 模型', () => {
  for (const harness of SUPPORTED_HARNESSES) {
    // The contract stays bare; only Pi/OMP argv uses the provider-qualified form.
    const expected = harness === 'pi' || harness === 'omp'
      ? 'opendesign-go/deepseek-v4.1-flash'
      : DEEPSEEK_MODEL;
    assert.ok(harnessCommand({ harness, model: DEEPSEEK_MODEL }, 'prompt').includes(expected));
    assert.throws(() => assertHarness({ harness, model: 'gpt-5' }), /deepseek-v4\.1-flash/);
  }
  assert.throws(() => assertHarness({ harness: 'other' as never, model: DEEPSEEK_MODEL }), /不支持/);
  // OMP is non-interactive, so --print is mandatory.
  assert.ok(harnessCommand({ harness: 'omp', model: DEEPSEEK_MODEL }, 'p').includes('--print'));
  // The prompt stays one argv element and is never interpreted as a command.
  assert.equal(harnessCommand({ harness: 'claude-code', model: DEEPSEEK_MODEL }, 'rm -rf /').at(-1), 'rm -rf /');
});

test('本地 harness 通过可注入受限 argv 执行且不伪造会话状态', async () => {
  const { run, calls } = recorder([() => 'done']);
  const executor = createLocalExecutor({
    run, harness: 'omp', env: { PYTHONPATH: 'safe' }, timeout: 1234,
  });
  const receipt = await executor.start(order, { harness: 'omp', model: DEEPSEEK_MODEL });
  assert.equal(receipt.status, 'started');
  assert.equal(receipt.identity?.model, DEEPSEEK_MODEL);
  assert.deepEqual(calls[0], ['omp', '--model', 'opendesign-go/deepseek-v4.1-flash', '--print', order.prompt]);
  // A one-shot local run has no observable session; unknown is the honest answer.
  assert.equal((await executor.inspect(order)).status, 'unknown');
  assert.equal((await executor.cancel(order)).status, 'unsupported');
  await assert.rejects(executor.start(order, { harness: 'pi', model: DEEPSEEK_MODEL }), /不符/);
});

test('遥测状态区分运行、完成与未知', () => {
  assert.equal(telemetryState('pending'), 'queued');
  assert.equal(telemetryState('waiting'), 'running');
  assert.equal(telemetryState('completed'), 'completed');
  assert.equal(telemetryState('cancelled'), 'cancelled');
  // Herdr agent_status: live states stay running, only done is completed.
  assert.equal(telemetryState('idle'), 'running');
  assert.equal(telemetryState('working'), 'running');
  assert.equal(telemetryState('blocked'), 'running');
  assert.equal(telemetryState('done'), 'completed');
  assert.equal(telemetryState('exploded'), 'unknown');
});

test('T3 适配器拒绝非 DeepSeek 模型，并对不支持的取消保持诚实', async () => {
  assert.throws(() => createT3Executor({
    run: async () => '', executable: t3Program, cli: resolve('bin/cli.js'), provider: 'p', model: 'gpt-5',
  }), /deepseek-v4\.1-flash/);
  const { run } = recorder([]);
  const executor = createT3Executor({
    run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
  });
  const cancelled = await executor.cancel({ ...order, sessionId: 'thread-1' });
  assert.equal(cancelled.status, 'unsupported');
  assert.match(cancelled.status === 'unsupported' ? cancelled.reason : '', /取消/);
});

test('T3 适配器注册项目、派单并持久化真实会话', async () => {
  let persisted: string | undefined;
  const { run, calls } = recorder([
    () => 'Added project 11111111-2222-3333-4444-555555555555',
    () => JSON.stringify({ threadId: 'thread-9' }),
  ]);
  const executor = createT3Executor({
    run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
    onProject: async (_order, projectId) => { persisted = projectId; },
  });
  // 未登记的档位必须在任何副作用（注册项目、开会话）之前就失败。
  await assert.rejects(
    executor.start(order, { harness: 'claude-code', model: DEEPSEEK_MODEL, effort: 'ultra' }),
    /T3 思考强度只允许/,
  );
  assert.equal(calls.length, 0);
  const receipt = await executor.start(order, { harness: 'claude-code', model: DEEPSEEK_MODEL });
  assert.equal(persisted, '11111111-2222-3333-4444-555555555555');
  assert.equal(receipt.status, 'started');
  assert.equal(receipt.sessionId, 'thread-9');
  const threadCall = calls[1];
  assert.equal(threadCall[threadCall.indexOf('--model') + 1], DEEPSEEK_MODEL);
  assert.equal(threadCall[threadCall.indexOf('--provider') + 1], 'claude-code-t3');
  // 未传 effort 时保持历史默认 high。
  assert.equal(threadCall[threadCall.indexOf('--option') + 1], 'effort=high');
  assert.equal(threadCall.at(-1), order.prompt);
});

test('T3 适配器登记档位集合内透传 effort，集合外直接拒绝', async () => {
  const launch = (effort?: string) => {
    const { run, calls } = recorder([() => JSON.stringify({ threadId: 'thread-9' })]);
    const executor = createT3Executor({
      run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
    });
    const spec = { harness: 'claude-code' as const, model: DEEPSEEK_MODEL,
      ...(effort === undefined ? {} : { effort }) };
    return { executor, calls, spec };
  };

  // 每个登记档位都原样出现在 argv，不被静默夹取或降级。
  for (const effort of T3_EFFORT_TIERS) {
    const { executor, calls, spec } = launch(effort);
    const receipt = await executor.start({ ...order, projectId: 'project-1' }, spec);
    assert.equal(receipt.status, 'started', effort);
    const argv = calls.at(-1)!;
    assert.equal(argv[argv.indexOf('--option') + 1], `effort=${effort}`, effort);
  }
  assert.equal(DEFAULT_T3_EFFORT, 'high');

  // 未登记档位（含空串与大小写变体）直接抛错，且不产生任何 CLI 调用。
  for (const effort of ['ultra', '', 'HIGH', 'medium ', 'high,low']) {
    const { executor, calls, spec } = launch(effort);
    await assert.rejects(
      executor.start({ ...order, projectId: 'project-1' }, spec),
      /T3 思考强度只允许/,
      effort,
    );
    assert.equal(calls.length, 0, effort);
  }
});

test('相关工作单只续派到可核对的原 High 会话，旧运行不能冒领回执', async () => {
  const followUp = { ...order, id: 'repair', projectId: 'project-1', sessionId: 'thread-1',
    continuation: { sessionId: 'thread-1', title: '初稿' } };
  const marker = 'AAP work order: repair\n';
  const detail = (latestRunId: string, sent?: string) => JSON.stringify({
    thread: { threadId: 'thread-1', projectId: 'project-1', title: '初稿', status: 'completed',
      model: DEEPSEEK_MODEL, providerInstanceId: 'claude-code-t3', latestRunId },
    messages: sent ? [{ role: 'user', runId: sent, text: marker + order.prompt }] : [],
  });
  const { run, calls } = recorder([
    () => detail('initial'), () => detail('initial'), () => '{}',
    () => detail('turn-2', 'turn-2'), () => detail('turn-2', 'turn-2'),
    () => detail('another', 'turn-2'),
  ]);
  const executor = createT3Executor({
    run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
    canContinue: async candidate => candidate.cwd === order.cwd,
  });
  const spec = { harness: 'claude-code' as const, model: DEEPSEEK_MODEL };
  assert.equal((await executor.inspect(followUp)).status, 'unknown');
  assert.equal((await executor.start(followUp, spec)).status, 'started');
  assert.equal((await executor.inspect(followUp)).identity?.runId, 'turn-2');
  assert.equal((await executor.start(followUp, spec)).status, 'reused');
  assert.equal((await executor.start(followUp, spec)).status, 'unknown');
  assert.deepEqual(calls.filter(args => args.includes('send')).map(args => args.slice(-2)),
    [['thread-1', marker + order.prompt]]);
});

test('重启时采纳原 T3 会话而不重派', async () => {
  const { run, calls } = recorder([
    () => JSON.stringify([{ threadId: 'thread-9', title: order.title, status: 'running',
      model: DEEPSEEK_MODEL, providerInstanceId: 'claude-code-t3' }]),
  ]);
  const executor = createT3Executor({
    run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
  });
  const receipt = await executor.start({ ...order, projectId: 'p-1', sessionId: 'thread-9' },
    { harness: 'claude-code', model: DEEPSEEK_MODEL });
  assert.equal(receipt.status, 'reused');
  assert.equal(receipt.sessionId, 'thread-9');
  assert.equal(calls.length, 1);
  assert.ok(calls[0].includes('list'));
  assert.ok(!calls[0].includes('start'));
});

test('T3 对账暴露真实模型，错误回执不会被接受', async () => {
  const { run } = recorder([
    () => JSON.stringify([{ threadId: 'thread-1', title: order.title, status: 'running',
      model: 'gpt-5', providerInstanceId: 'claude-code-t3' }]),
  ]);
  const executor = createT3Executor({
    run, executable: t3Program, cli: resolve('bin/cli.js'), provider: 'claude-code-t3',
  });
  const receipt = await executor.inspect({ ...order, projectId: 'p-1', sessionId: 'thread-1' });
  assert.equal(receipt.status, 'running');
  assert.equal(receipt.identity?.model, 'gpt-5');
  assert.equal(matchesWorkOrder(receipt.identity, order), true);
});

test('对账发现外部会话与持久记录不一致时按未知处理', async () => {
  const executor = {
    id: 'stub',
    start: async () => ({ status: 'unknown' as const }),
    inspect: async () => ({ status: 'running' as const, sessionId: 'thread-other' }),
    cancel: async () => ({ status: 'unsupported' as const, reason: '无' }),
  };
  const receipt = await reconcileSession(executor, { ...order, sessionId: 'thread-9' });
  assert.equal(receipt.status, 'unknown');
  assert.match(receipt.reason ?? '', /不一致/);
  const adopted = await reconcileSession(executor, { ...order, sessionId: 'thread-other' });
  assert.equal(adopted.status, 'running');
});
