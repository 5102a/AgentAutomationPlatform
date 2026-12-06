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

  const report = analyzeMcpTraces(records, 'all', null);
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
});
