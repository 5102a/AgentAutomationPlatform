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
});
