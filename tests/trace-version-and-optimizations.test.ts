import assert from 'node:assert/strict';
import { mkdir, mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { analyzeMcpTraces, readMcpArchivedTraces } from '../src/cli/commands/trace.ts';
import { runCli } from '../src/cli/index.ts';

function captureIo() {
  let out = '';
  let err = '';
  return {
    stdout: { write(s: string) { out += s; } },
    stderr: { write(s: string) { err += s; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('aap trace analyze：聚合 Browser + Desktop index.jsonl 并支持 --aap-version / --by-version', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aap-trace-all-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const browserTraces = join(dataDir, 'mcp', 'browser_task', 'browser-recovery', 'traces');
  const desktopTraces = join(dataDir, 'mcp', 'computer_use', 'traces');
  await mkdir(browserTraces, { recursive: true });
  await mkdir(desktopTraces, { recursive: true });

  await writeFile(
    join(browserTraces, 'index.jsonl'),
    [
      JSON.stringify({
        traceId: 'br-1',
        tool: 'browser_task',
        ok: true,
        elapsedMs: 1200,
        aapVersion: 'v0.1.91',
        ts: '2026-12-04T01:00:00.000Z',
      }),
      JSON.stringify({
        traceId: 'br-2',
        tool: 'browser_task',
        ok: false,
        stopReason: 'sensitive_blocked',
        blocked: 'sensitive',
        errorCode: 'SENSITIVE_WINDOW_BLOCKED',
        elapsedMs: 400,
        aapVersion: 'v0.1.91',
        ts: '2026-12-04T01:01:00.000Z',
      }),
      JSON.stringify({
        traceId: 'br-3',
        tool: 'browser_task',
        ok: false,
        errorCode: 'TASK_CANCELLED',
        errorSummary: 'Browser task cancelled by caller',
        elapsedMs: 300,
        aapVersion: 'v0.1.90',
        ts: '2026-12-04T01:02:00.000Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );
  await writeFile(
    join(desktopTraces, 'index.jsonl'),
    JSON.stringify({
      traceId: 'dt-1',
      tool: 'desktop_task',
      ok: true,
      elapsedMs: 2500,
      aapVersion: 'v0.1.91',
      ts: '2026-12-04T01:03:00.000Z',
    }) + '\n',
    'utf8',
  );

  const env = { ...process.env, AAP_DATA_DIR: dataDir };
  const records = await readMcpArchivedTraces('all', env);
  assert.equal(records.length, 4);
  assert.equal(records.find(r => r.traceId === 'br-2')?.status, 'blocked');

  const report = await analyzeMcpTraces(records, 'all', null);
  assert.equal(report.totalTraces, 4);
  assert.equal(report.succeeded, 2);
  assert.equal(report.blocked, 1);
  assert.equal(report.failed, 1);
  assert.equal(report.byVersion.length, 2);
  assert.equal(report.byVersion[0]?.aapVersion, 'v0.1.91');
  assert.ok(report.failureClusters.some(c => c.category === 'safety_guard_blocked'));
  assert.ok(report.failureClusters.some(c => c.category === 'cancelled'));

  const io = captureIo();
  const code = await runCli(
    ['trace', 'analyze', '--aap-version', 'v0.1.91', '--by-version', '--json'],
    { env, stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0, io.err);
  const cliReport = JSON.parse(io.out) as { totalTraces: number; byVersion: Array<{ aapVersion: string }> };
  assert.equal(cliReport.totalTraces, 3);
  assert.equal(cliReport.byVersion[0]?.aapVersion, 'v0.1.91');

  // 验证新增的 aap trace show / runtime / --compare 能力
  await writeFile(
    join(desktopTraces, 'cu_demo_trace01.jsonl'),
    [
      JSON.stringify({ ts: '2026-12-05T00:00:00.000Z', event: 'trace_started', domain: 'desktop', tool: 'desktop_task' }),
      JSON.stringify({ ts: '2026-12-05T00:00:01.000Z', event: 'observe', tag: 'step-0', durationMs: 320, a11yCount: 0, screenshotPath: '/tmp/s0.jpg' }),
      JSON.stringify({ ts: '2026-12-05T00:00:05.000Z', event: 'model_turn', turn: 1, durationMs: 4000, inputTokens: 900, outputTokens: 120, plannedTools: ['click'] }),
      JSON.stringify({ ts: '2026-12-05T00:00:05.200Z', event: 'action', step: 1, action: 'click', targeting: 'raw_coord', durationMs: 120 }),
      JSON.stringify({ ts: '2026-12-05T00:00:05.300Z', event: 'task_summary', totalMs: 5300 }),
    ].join('\n') + '\n',
    'utf8',
  );
  const showIo = captureIo();
  const showCode = await runCli(
    ['trace', 'show', 'cu_demo_trace01', '--events', '--json'],
    { env, stdout: showIo.stdout, stderr: showIo.stderr },
  );
  assert.equal(showCode, 0, showIo.err);
  const shown = JSON.parse(showIo.out) as { traceId: string; domain: string; summary: { anomalyTags: string[] }; diagnosis: { primaryBottleneck: { phase: string } } };
  assert.equal(shown.traceId, 'cu_demo_trace01');
  assert.equal(shown.domain, 'desktop');
  assert.ok(shown.summary.anomalyTags.includes('MODEL_LATENCY_DOMINATED'));
  assert.equal(shown.diagnosis.primaryBottleneck.phase, 'model');

  const cmpIo = captureIo();
  const cmpCode = await runCli(
    ['trace', 'analyze', '--compare', 'v0.1.90..v0.1.91', '--json'],
    { env, stdout: cmpIo.stdout, stderr: cmpIo.stderr },
  );
  assert.equal(cmpCode, 0, cmpIo.err);
  const cmpReport = JSON.parse(cmpIo.out) as { versionComparison: { from: string; to: string; delta: { successRateDeltaPct: number } } };
  assert.equal(cmpReport.versionComparison.from, 'v0.1.90');
  assert.equal(cmpReport.versionComparison.to, 'v0.1.91');
  assert.ok(cmpReport.versionComparison.delta.successRateDeltaPct > 0);

  const rtIo = captureIo();
  const rtCode = await runCli(['trace', 'runtime', '--json'], { env, stdout: rtIo.stdout, stderr: rtIo.stderr });
  assert.equal(rtCode, 0, rtIo.err);
  assert.deepEqual(JSON.parse(rtIo.out).events, []);

  // 验证 --since 48h 窗口过滤与非法选项严格报错（禁止静默退化扫全库）
  const recentTs = new Date(Date.now() - 2 * 3_600_000).toISOString();
  await writeFile(
    join(desktopTraces, 'index.jsonl'),
    [
      JSON.stringify({ traceId: 'dt-old', tool: 'desktop_task', ok: true, elapsedMs: 2500, aapVersion: 'v0.1.91', ts: '2020-01-01T00:00:00.000Z' }),
      JSON.stringify({ traceId: 'dt-recent', tool: 'desktop_task', ok: true, elapsedMs: 1200, aapVersion: 'v0.1.102', ts: recentTs }),
    ].join('\n') + '\n',
    'utf8',
  );
  const sinceIo = captureIo();
  const sinceCode = await runCli(
    ['trace', 'analyze', '--source', 'desktop', '--since', '48h', '--json'],
    { env, stdout: sinceIo.stdout, stderr: sinceIo.stderr },
  );
  assert.equal(sinceCode, 0, sinceIo.err);
  const sinceReport = JSON.parse(sinceIo.out) as { windowDays: number; totalTraces: number };
  assert.equal(sinceReport.windowDays, 2);
  assert.equal(sinceReport.totalTraces, 1);

  const badFlagIo = captureIo();
  const badFlagCode = await runCli(
    ['trace', 'analyze', '--bogus-opt', '123', '--json'],
    { env, stdout: badFlagIo.stdout, stderr: badFlagIo.stderr },
  );
  assert.equal(badFlagCode, 2);

  // 验证 --since 8760d 超限拦截、--days 与 --since 互斥拦截、其他子命令非法选项拦截
  const hugeSinceIo = captureIo();
  assert.equal(await runCli(['trace', 'analyze', '--since', '8760d', '--json'], { env, stdout: hugeSinceIo.stdout, stderr: hugeSinceIo.stderr }), 2);

  const conflictIo = captureIo();
  assert.equal(await runCli(['trace', 'analyze', '--days', '7', '--since', '48h', '--json'], { env, stdout: conflictIo.stdout, stderr: conflictIo.stderr }), 2);

  const badListFlag = captureIo();
  assert.equal(await runCli(['trace', 'list', '--bogus', '--json'], { env, stdout: badListFlag.stdout, stderr: badListFlag.stderr }), 2);

  // 验证 --include-localhost 透传：默认排除 localhost 配方候选，加 --include-localhost 后纳入
  await writeFile(
    join(browserTraces, 'index.jsonl'),
    [
      JSON.stringify({ traceId: 'br_loc_1', tool: 'browser_task', ok: true, elapsedMs: 1200, origin: 'http://127.0.0.1:4173', ts: recentTs }),
      JSON.stringify({ traceId: 'br_loc_2', tool: 'browser_task', ok: true, elapsedMs: 1400, origin: 'http://127.0.0.1:4173', ts: recentTs }),
    ].join('\n') + '\n',
    'utf8',
  );
  const noLocIo = captureIo();
  assert.equal(await runCli(['trace', 'analyze', '--source', 'browser', '--json'], { env, stdout: noLocIo.stdout, stderr: noLocIo.stderr }), 0, noLocIo.err);
  assert.equal((JSON.parse(noLocIo.out) as { recipeCandidates: unknown[] }).recipeCandidates.length, 0);

  const withLocIo = captureIo();
  assert.equal(await runCli(['trace', 'analyze', '--source', 'browser', '--include-localhost', '--json'], { env, stdout: withLocIo.stdout, stderr: withLocIo.stderr }), 0, withLocIo.err);
  assert.equal((JSON.parse(withLocIo.out) as { recipeCandidates: unknown[] }).recipeCandidates.length, 1);
});

test('trace suggest is offline and only prepares a minimal request on explicit opt-in', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-suggest-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.json');
  const observation = 'A notification takes the tap meant for the row.';
  await writeFile(file, JSON.stringify({ status: 'failed', observation }));
  const argv = ['trace', 'suggest', '--sample', file, '--mode', 'system-one', '--json'];
  const offline = captureIo();
  assert.equal(await runCli(argv, offline), 0, offline.err);
  assert.equal(JSON.parse(offline.out).reason, 'unavailable');
  let calls = 0;
  const chooseOne = async (args: { options: string[] }) => {
    calls++;
    return { structuredContent: { choice: args.options[0], confidence: 0.97, needs_review: false } };
  };
  const online = captureIo();
  assert.equal(await runCli(argv, { ...online, chooseOne }), 0, online.err);
  assert.equal(JSON.parse(online.out).source, 'system_one');
  for (const mode of [[], ['--mode', 'prepare']]) {
    const io = captureIo();
    const result = await runCli(['trace', 'suggest', '--sample', file, ...mode, '--json'], {
      env: { AAP_DATA_DIR: dir }, stdout: io.stdout, stderr: io.stderr, chooseOne,
    });
    assert.equal(result, 0, io.err);
    const report = JSON.parse(io.out);
    assert.equal(report.category, 'execution_error');
    assert.equal(report.outcome, 'review');
    assert.equal(report.request?.arguments.state, mode.length ? observation : undefined);
    assert.equal(io.out.includes(observation), mode.length > 0);
  }
  assert.equal(calls, 1);
});

test('trace suggest replay accepts only the prepared request and an accounted local reply', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-replay-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.json');
  const receipt = join(dir, 'receipt.json');
  const observation = 'A notification takes the tap meant for the row.';
  await writeFile(file, JSON.stringify({ status: 'failed', observation }));
  const argv = ['trace', 'suggest', '--sample', file, '--json'];
  let calls = 0;
  const invoke = async (...flags: string[]) => {
    const io = captureIo();
    assert.equal(await runCli([...argv, ...flags], {
      ...io, chooseOne: async () => { calls++; },
    }), 0, io.err);
    return JSON.parse(io.out);
  };
  const { request } = await invoke('--mode', 'prepare');
  const args = request.arguments;
  const structuredContent = {
    choice: args.options[0], confidence: 0.93, needs_review: false, cost_usd: 0, elapsed_ms: 37,
  };
  const reply = { isError: false, structuredContent };
  const replay = async (data: unknown) => {
    await writeFile(receipt, JSON.stringify(data));
    const report = await invoke('--mode', 'replay', '--receipt', receipt);
    assert.ok(!JSON.stringify(report).includes(observation));
    return report;
  };
  assert.equal((await replay({ request, reply })).outcome, 'occlusion');
  for (const invalid of [
    { request: { ...request, name: 'other' }, reply },
    ...[{ state: 'Other.' }, { question: 'Other?' }, { options: [...args.options].reverse() }]
      .map(patch => ({ request: { ...request, arguments: { ...args, ...patch } }, reply })),
    { request, reply: { structuredContent } },
    { request, reply: { ...reply, isError: true } },
    ...[{ cost_usd: undefined }, { elapsed_ms: undefined }, { confidence: 0.5 },
      { needs_review: true }, { probabilities: {} },
      { probabilities: { [args.options[0]]: 0.02, [args.options[1]]: 0.98, [args.options[2]]: 0 } }]
      .map(patch => ({ request, reply: { ...reply, structuredContent: { ...structuredContent, ...patch } } })),
  ]) assert.equal((await replay(invalid)).outcome, 'review');
  for (const flags of [['--mode', 'replay'], ['--receipt', receipt], ['--mode', 'system-one', '--receipt', receipt]]) {
    assert.notEqual(await runCli([...argv, ...flags], captureIo()), 0);
  }
  await writeFile(file, JSON.stringify({ status: 'failed', observation: '数据不同。' }));
  assert.equal((await replay({ request, reply })).outcome, 'mismatch');
  assert.equal(calls, 0);
});

test('trace suggest returns JSON errors without breaking the next embedded command', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-invalid-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = join(dir, 'sample.json');
  const argv = ['trace', 'suggest', '--sample', file, '--json'];
  await writeFile(file, JSON.stringify({ status: 'failed', observation: 'token Fixture' }));
  for (const mode of ['rules', 'system-one', 'prepare']) {
    const io = captureIo();
    assert.equal(await runCli([...argv, '--mode', mode], io), 1);
    assert.equal(JSON.parse(io.err).ok, false);
    assert.doesNotMatch(io.err, /Fixture/);
  }
  await writeFile(file, JSON.stringify({ status: 'failed', observation: '弹窗遮住按钮。' }));
  const next = captureIo();
  assert.equal(await runCli(argv, next), 0);
  assert.equal(JSON.parse(next.out).outcome, 'occlusion');
});

test('empty CLI trace report distinguishes no samples from success and reports scan coverage', async t => {
  const dataDir = await mkdtemp(join(tmpdir(), 'aap-trace-empty-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const io = captureIo();
  const code = await runCli(['trace', 'analyze', '--json'], { env: { ...process.env, AAP_DATA_DIR: dataDir }, stdout: io.stdout, stderr: io.stderr });
  assert.equal(code, 0, io.err);
  const report = JSON.parse(io.out);
  assert.equal(report.successRate, null);
  assert.equal(report.coverage.length, 3);
  assert.equal(report.taskMetrics.tokensPerSuccess, null);
});
