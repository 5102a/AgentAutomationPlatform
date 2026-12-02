import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { promisify } from 'node:util';
import type { TraceTreeSnapshotView } from '@aap/sdk';
import { exportTraceTreeToDevArchive, sanitizeArchiveText } from '../src/execution/trace-archive.ts';
import { analyzeArchivedTraces, readArchivedTraces, readMcpArchivedTraces } from '../src/cli/commands/trace.ts';
import { runCli } from '../src/cli/index.ts';
import { verifyDispatchPreflight, type DetectedWorkspaceContext } from '../src/cli/commands/run.ts';

const exec = promisify(execFile);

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

test('sanitizeArchiveText preserves aap-task-trace-v2 schema while redacting real sk- API keys', () => {
  assert.equal(sanitizeArchiveText('aap-task-trace-v2'), 'aap-task-trace-v2');
  assert.equal(sanitizeArchiveText('disk-trace-v2-ok'), 'disk-trace-v2-ok');
  assert.equal(
    sanitizeArchiveText('key is sk-live-secret-token-123456 in header'),
    'key is [REDACTED] in header',
  );
  assert.equal(
    sanitizeArchiveText('sk-proj-abc1234567890xyz'),
    '[REDACTED]',
  );
});

test('exportTraceTreeToDevArchive stamps AAP version metadata and keeps schema intact', async t => {
  const archiveRoot = await mkdtemp(join(tmpdir(), 'aap-trace-ver-'));
  t.after(() => rm(archiveRoot, { recursive: true, force: true }));

  const snapshot = {
    rootTaskId: '11111111-1111-4111-8111-111111111111',
    truncated: false,
    gaps: [],
    executionSummary: {
      totalDurationMs: 12_340,
      retryCount: 1,
      deferCount: 0,
      failedStepCount: 0,
      actualLlmCost: 0.02,
      totalTokens: 1500,
    },
    nodes: [
      {
        taskId: '11111111-1111-4111-8111-111111111111',
        parentTaskId: null,
        title: 'test version stamp',
        workflow: 'agent.code-quick-fix.v1',
        status: 'delivered',
        version: 1,
        createdAt: '2026-12-02T01:00:00.000Z',
        updatedAt: '2026-12-02T01:00:12.000Z',
        frozenInput: null,
        execution: {
          totalDurationMs: 12_340,
          retryCount: 1,
          deferCount: 0,
          failedStepCount: 0,
          actualLlmCost: 0.02,
          totalTokens: 1500,
          steps: [
            {
              stepId: 's1',
              key: 'quick',
              attempt: 1,
              status: 'completed',
              durationMs: 12_340,
              error: null,
            },
          ],
        },
        agentState: null,
      },
    ],
  } as unknown as TraceTreeSnapshotView;

  const writtenPath = await exportTraceTreeToDevArchive(archiveRoot, snapshot, {
    aapVersion: { release: '0.1.76', cliVersion: '0.1.76', gitSha: 'deadbeef1234567890', platform: 'win32' },
  });
  const saved = JSON.parse(await readFile(writtenPath, 'utf8')) as Record<string, unknown>;
  assert.equal(saved.schema, 'aap-task-trace-v2');
  assert.equal(saved.aapVersion, 'v0.1.76');
  assert.deepEqual(saved.aap, {
    release: 'v0.1.76',
    cliVersion: '0.1.76',
    gitSha: 'deadbeef1234',
    platform: 'win32',
  });

  // Also write a legacy trace without aapVersion to verify legacy/unknown bucketing
  await writeFile(
    join(archiveRoot, 'dev', 'trace-legacy-v1.json'),
    JSON.stringify({
      schema: 'aap-task-trace-v2',
      workflow: 'agent.code-quick-fix.v1',
      rootTaskId: '22222222-2222-4222-8222-222222222222',
      status: 'failed',
      durationMs: 5000,
      steps: [{ stepKey: 'quick', status: 'failed', error: 'timeout waiting for worker' }],
      at: '2026-12-01T00:00:00.000Z',
    }),
    'utf8',
  );

  const records = await readArchivedTraces(archiveRoot);
  assert.equal(records.length, 2);
  const report = analyzeArchivedTraces(records, archiveRoot, null);
  assert.equal(report.byVersion.length, 2);
  assert.equal(report.byVersion[0]?.aapVersion, 'v0.1.76');
  assert.equal(report.byVersion[0]?.successRate, 100);
  assert.equal(report.byVersion[1]?.aapVersion, 'legacy/unknown');
  assert.equal(report.byVersion[1]?.failed, 1);

  // CLI --aap-version filter & --by-version table output
  const io = captureIo();
  const code = await runCli(
    ['trace', 'analyze', '--dir', archiveRoot, '--aap-version', 'v0.1.76', '--by-version', '--json'],
    { stdout: io.stdout, stderr: io.stderr },
  );
  assert.equal(code, 0, io.err);
  const cliReport = JSON.parse(io.out) as { totalTraces: number; byVersion: Array<{ aapVersion: string }> };
  assert.equal(cliReport.totalTraces, 1);
  assert.equal(cliReport.byVersion[0]?.aapVersion, 'v0.1.76');
});

test('readMcpArchivedTraces classifies desktop sensitive_blocked cleanly and parses aapVersion', async t => {
  const dir = await mkdtemp(join(tmpdir(), 'aap-mcp-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const browserCfg = join(dir, 'local.json');
  const tracesDir = join(dir, 'browser-recovery', 'traces');
  await mkdir(tracesDir, { recursive: true });
  await writeFile(
    join(tracesDir, 'index.jsonl'),
    [
      JSON.stringify({
        traceId: 'br-1',
        tool: 'browser_task',
        ok: true,
        elapsedMs: 1200,
        aapVersion: 'v0.1.76',
        time: '2026-12-02T01:00:00.000Z',
      }),
      JSON.stringify({
        traceId: 'br-2',
        tool: 'browser_task',
        ok: false,
        stopReason: 'sensitive_blocked',
        blocked: 'sensitive',
        errorCode: 'SENSITIVE_WINDOW_BLOCKED',
        elapsedMs: 400,
        aapVersion: 'v0.1.76',
        time: '2026-12-02T01:01:00.000Z',
      }),
    ].join('\n') + '\n',
    'utf8',
  );

  const records = await readMcpArchivedTraces('browser', { AAP_BROWSER_TASK_CONFIG: browserCfg });
  assert.equal(records.length, 2);
  const blocked = records.find(r => r.taskId === 'br-2');
  assert.equal(blocked?.status, 'rejected');
  assert.equal(blocked?.aapVersion, 'v0.1.76');
  const report = analyzeArchivedTraces(records, dir, null);
  assert.equal(report.failureClusters[0]?.category, 'safety_guard_blocked');
});

test('verifyDispatchPreflight catches invalid or unreachable baseCommit and accepts real HEAD', async t => {
  const repoDir = await mkdtemp(join(tmpdir(), 'aap-preflight-'));
  t.after(() => rm(repoDir, { recursive: true, force: true }));
  await exec('git', ['init'], { cwd: repoDir });
  await exec('git', ['config', 'user.email', 'test@example.com'], { cwd: repoDir });
  await exec('git', ['config', 'user.name', 'Test'], { cwd: repoDir });
  await writeFile(join(repoDir, 'README.md'), 'hello\n', 'utf8');
  await exec('git', ['add', 'README.md'], { cwd: repoDir });
  await exec('git', ['commit', '-m', 'init'], { cwd: repoDir });
  const head = (await exec('git', ['rev-parse', 'HEAD'], { cwd: repoDir })).stdout.trim();

  const workspace: DetectedWorkspaceContext = {
    cwd: repoDir,
    isGitRepo: true,
    repository: repoDir,
    repoId: 'test-repo',
    baseCommit: head,
    defaultAllowedPaths: ['.'],
  };

  // Valid HEAD passes
  await assert.doesNotReject(() => verifyDispatchPreflight(workspace, { baseCommit: head }));
  // Invalid SHA format fails
  await assert.rejects(
    () => verifyDispatchPreflight(workspace, { baseCommit: 'not-a-sha' }),
    /必须是 40 位十六进制/,
  );
  // Unreachable 40-hex SHA fails fast
  await assert.rejects(
    () => verifyDispatchPreflight(workspace, { baseCommit: '0'.repeat(40) }),
    /不可达或不存在/,
  );
  // skipPreflight bypasses check
  await assert.doesNotReject(() => verifyDispatchPreflight(workspace, { baseCommit: '0'.repeat(40) }, { skipPreflight: true }));
});
