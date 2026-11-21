import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { PgLedger } from '../src/postgres/ledger.ts';
import {
  PgRsiExperiments,
  type BaselineCacheEntry,
  type CreateExperimentInput,
} from '../src/rsi/experiments.ts';
import {
  createRsiArchive,
  sanitizeArchiveObject,
  sanitizeArchiveText,
  type BlindAggregateSummary,
} from '../src/rsi/archive.ts';
import {
  reviewEvidenceOf,
  verifyReview,
  verifyReviewEvidence,
  workOrderKey,
  type ReviewReceipt,
  type ReviewRecord,
} from '../src/rsi/review.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const base = 'a'.repeat(40);
const candidate = 'b'.repeat(40);
const stage = '07-aap-phase-05';
const trace = {
  taskId: '11111111-2222-4333-8444-555555555555',
  version: 1,
  cursor: 8,
  events: ['task.review'],
};
const workOrder = workOrderKey(stage, trace);

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pools: pg.Pool[];
  connect(): pg.Pool;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  const schema = `aap_rsi_exp_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools: pg.Pool[] = [];
  return {
    schema,
    admin,
    pools,
    connect() {
      const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
      pools.push(pool);
      return pool;
    },
    async teardown() {
      await Promise.all(pools.splice(0).map(pool => pool.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

function experimentInput(overrides: Partial<CreateExperimentInput> = {}): CreateExperimentInput {
  return {
    id: 'exp-1',
    track: 'object',
    mode: 'mode-a',
    budgetAccount: 'acct-rsi-1',
    budgetCapMinor: 5000,
    baseSha: base,
    baseline0Sha: base,
    epochId: 'epoch-1',
    metadata: { topic: 'v6-B' },
    ...overrides,
  };
}

test('迁移序列连续递增登记且 009 幂等应用', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    const first = await pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    await migrate(pool);
    const { rows } = await pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations ORDER BY version');
    assert.deepEqual(rows, first.rows);
    const versions = rows.map(row => row.version);
    assert.ok(versions.length >= 9, `应至少登记 9 份迁移，实际 ${versions.length}`);
    assert.deepEqual(
      versions,
      Array.from({ length: versions.length }, (_, index) => index + 1),
    );
    const migration9 = rows.find(row => row.version === 9);
    assert.ok(migration9, '应包含迁移 9（009_rsi_experiments.sql）');
    assert.match(migration9.sha256, /^[0-9a-f]{64}$/);
    for (const row of rows) {
      assert.match(row.sha256, /^[0-9a-f]{64}$/);
    }
    // 009 新建的表全部可查询，且既有表不受影响。
    for (const table of [
      'rsi_experiments', 'rsi_candidates', 'rsi_bench_runs',
      'rsi_baseline_cache', 'rsi_epoch_budgets', 'rsi_stages', 'rsi_reviews',
    ]) {
      const { rows: [probe] } = await pool.query<{ present: string | null }>(
        'SELECT to_regclass($1::text)::text AS present', [table]);
      assert.equal(probe.present, table, table);
    }
  } finally {
    await f.teardown();
  }
});

test('CHECK 约束拒绝越界运行序号与非法计算档位', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  try {
    await migrate(pool);
    const exp = new PgRsiExperiments(pool);
    await exp.createExperiment(experimentInput());
    await exp.createCandidate({
      id: 'cand-1', experimentId: 'exp-1', branchIndex: 1, scopeLayer: 'general',
      priorityTier: 'P1', baseSha: base,
    });
    const insert = (runIndex: number, tier: string) => pool.query(`
      INSERT INTO rsi_bench_runs(id, experiment_id, candidate_id, suite, task_id,
        bench_version, compute_tier, run_index)
      VALUES ($1,'exp-1','cand-1','dev','task-1','bench-v1',$2,$3)
    `, [randomUUID(), tier, runIndex]);
    await assert.rejects(insert(5, '1.0x'), /rsi_bench_runs/);
    await assert.rejects(insert(0, '1.0x'), /rsi_bench_runs/);
    await assert.rejects(insert(1, '1.2x'), /rsi_bench_runs/);
    await insert(1, '1.0x');
    // The unique binding covers the compute tier, so the other approved tier is
    // a distinct row while the exact same binding is rejected.
    await insert(1, '1.5x');
    await assert.rejects(insert(1, '1.0x'), /rsi_bench_runs/,
      '同一(候选, 套件, 题目, 版本, 档位, 序号)只能有一行');
  } finally {
    await f.teardown();
  }
});

test('试验、候选、断点续跑评测、基线缓存与 Mode A 连续失败停机', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  const restarted = f.connect();
  try {
    await migrate(pool);
    const ledger = new PgLedger(pool);
    const exp = new PgRsiExperiments(pool);

    // 建试验时同时开顶层预算池。
    const experiment = await exp.createExperiment(experimentInput(), ledger);
    assert.equal(experiment.status, 'running');
    assert.equal(experiment.budgetCapMinor, 5000);
    assert.deepEqual(await ledger.budget('acct-rsi-1'), {
      account: 'acct-rsi-1', capMinor: 5000, reservedMinor: 0, spentMinor: 0,
    });
    // 同一 id 同绑定可重放，不同绑定被拒绝。
    assert.equal((await exp.createExperiment(experimentInput())).id, 'exp-1');
    await assert.rejects(exp.createExperiment(experimentInput({ budgetCapMinor: 9000 })), /另一组/);

    // 候选携带预注册 Manifest。
    const manifest = { files: ['src/rsi/archive.ts'], intent: 'add-archive' };
    const cand = await exp.createCandidate({
      id: 'cand-1', experimentId: 'exp-1', branchIndex: 1, scopeLayer: 'repo-aap',
      priorityTier: 'P0', baseSha: base, candidateSha: candidate, manifest,
    });
    assert.deepEqual(cand.manifest, manifest);
    assert.equal(cand.status, 'queued');
    await assert.rejects(exp.createCandidate({
      id: 'cand-2', experimentId: 'exp-1', branchIndex: 1, scopeLayer: 'general',
      priorityTier: 'P2', baseSha: base,
    }), /rsi_candidates/, '同一试验的分支序号唯一');
    await exp.recordCandidateCalibration('cand-1', { predicted: 0.8, observed: 0.75 });
    assert.deepEqual((await exp.readCandidate('cand-1')).calibration, { predicted: 0.8, observed: 0.75 });

    // 分题写入，重启后同一绑定命中同一行而不是新增。
    const tasks = ['task-a', 'task-b', 'task-c'];
    for (const [index, taskId] of tasks.entries()) {
      await exp.upsertBenchRun({
        id: randomUUID(), experimentId: 'exp-1', candidateId: 'cand-1', suite: 'dev',
        taskId, benchVersion: 'bench-v1', computeTier: '1.0x', runIndex: 1,
        status: 'running',
      });
      const first = await exp.upsertBenchRun({
        id: randomUUID(), experimentId: 'exp-1', candidateId: 'cand-1', suite: 'dev',
        taskId, benchVersion: 'bench-v1', computeTier: '1.0x', runIndex: 1,
        status: 'completed', passed: index !== 1, metrics: { latencyMs: 10 + index },
      });
      assert.equal(first.status, 'completed');
    }
    const done = await exp.upsertBenchRun({
      id: randomUUID(), experimentId: 'exp-1', candidateId: 'cand-1', suite: 'dev',
      taskId: 'task-a', benchVersion: 'bench-v1', computeTier: '1.0x', runIndex: 1,
      status: 'completed', passed: true, metrics: { latencyMs: 10 },
    });
    assert.equal(done.metrics?.latencyMs, 10);
    const runs = await new PgRsiExperiments(restarted).listBenchRuns('cand-1', 'dev');
    assert.equal(runs.length, 3, '断点续跑不重复写入');
    assert.deepEqual(runs.map(run => [run.taskId, run.passed]), [
      ['task-a', true], ['task-b', false], ['task-c', true],
    ]);
    assert.equal((await exp.listBenchRuns('cand-1', 'anchor')).length, 0);

    // 两档计算基线独立缓存。
    const entry = (tier: '1.0x' | '1.5x', passed: boolean): BaselineCacheEntry => ({
      baseSha: base, benchVersion: 'bench-v1', modelSpec: 'deepseek-v4.1-flash-high',
      computeTier: tier, suite: 'dev', taskId: 'task-a', runIndex: 1, passed,
      metrics: { latencyMs: tier === '1.0x' ? 10 : 15 },
    });
    await exp.putBaselineCache(entry('1.0x', true));
    await exp.putBaselineCache(entry('1.5x', false));
    await exp.putBaselineCache(entry('1.0x', true));
    const query = {
      baseSha: base, benchVersion: 'bench-v1', modelSpec: 'deepseek-v4.1-flash-high', suite: 'dev',
    } as const;
    assert.deepEqual(
      (await exp.getBaselineCache({ ...query, computeTier: '1.0x' })).map(item => [item.computeTier, item.passed]),
      [['1.0x', true]],
    );
    assert.deepEqual(
      (await exp.getBaselineCache({ ...query, computeTier: '1.5x' })).map(item => [item.computeTier, item.passed]),
      [['1.5x', false]],
    );
    await assert.rejects(exp.putBaselineCache(entry('1.0x', false)), /不能.*覆盖|另一组/);

    // Mode A：连续 3 次失败触发 paused_stop，重置后恢复计数。
    let failure = await exp.incrementFailureAndCheckStop('exp-1');
    assert.deepEqual(failure, { consecutiveFailures: 1, pausedStop: false });
    await exp.resetFailures('exp-1');
    failure = await exp.incrementFailureAndCheckStop('exp-1', 2);
    assert.deepEqual(failure, { consecutiveFailures: 1, pausedStop: false });
    failure = await exp.incrementFailureAndCheckStop('exp-1', 2);
    assert.deepEqual(failure, { consecutiveFailures: 2, pausedStop: true });
    assert.equal((await exp.readExperiment('exp-1')).status, 'paused_stop');

    // 默认阈值是 3 次。
    await exp.createExperiment(experimentInput({ id: 'exp-2', budgetAccount: 'acct-rsi-2' }));
    for (const expected of [1, 2]) {
      assert.equal((await exp.incrementFailureAndCheckStop('exp-2')).consecutiveFailures, expected);
    }
    const third = await exp.incrementFailureAndCheckStop('exp-2');
    assert.deepEqual(third, { consecutiveFailures: 3, pausedStop: true });

    // Mode B 不因连续失败停机。
    await exp.createExperiment(experimentInput({ id: 'exp-3', mode: 'mode-b', budgetAccount: 'acct-rsi-3' }));
    for (let index = 0; index < 4; index += 1) {
      assert.equal((await exp.incrementFailureAndCheckStop('exp-3')).pausedStop, false);
    }
    assert.equal((await exp.readExperiment('exp-3')).status, 'running');
    await assert.rejects(exp.readExperiment('missing'), /不存在/);
  } finally {
    await f.teardown();
  }
});

test('纪元评估预算消耗两次后封存，第三次被拒绝', { skip }, async () => {
  const f = await fixture();
  const pool = f.connect();
  const restarted = f.connect();
  try {
    await migrate(pool);
    const exp = new PgRsiExperiments(pool);
    const epoch = await exp.registerEpoch('epoch-1', 'c'.repeat(64), 2, { incumbent: 'sha-1' });
    assert.deepEqual([epoch.maxEvals, epoch.usedEvals, epoch.sealed], [2, 0, false]);
    assert.deepEqual(epoch.anchorComparison, { incumbent: 'sha-1' });
    // 同绑定幂等，不同预算冲突。
    assert.equal((await exp.registerEpoch('epoch-1', 'c'.repeat(64), 2, { incumbent: 'sha-1' })).maxEvals, 2);
    await assert.rejects(exp.registerEpoch('epoch-1', 'c'.repeat(64), 3), /另一份/);

    const first = await exp.consumeEpochBudget('epoch-1');
    assert.deepEqual([first.usedEvals, first.sealed], [1, false]);
    // 跨连接并发扣减仍在行锁内串行，总计正好 2 次。
    const second = await new PgRsiExperiments(restarted).consumeEpochBudget('epoch-1');
    assert.deepEqual([second.usedEvals, second.sealed], [2, true]);
    await assert.rejects(exp.consumeEpochBudget('epoch-1'), /封存/);
    await assert.rejects(exp.consumeEpochBudget('epoch-missing'), /不存在/);

    // 并发下只会有一个成功者拿到最后一格。
    await exp.registerEpoch('epoch-2', 'd'.repeat(64), 1);
    const racers = await Promise.allSettled([
      exp.consumeEpochBudget('epoch-2'),
      new PgRsiExperiments(restarted).consumeEpochBudget('epoch-2'),
    ]);
    const winners = racers.filter(result => result.status === 'fulfilled');
    const failures = racers.filter((result): result is PromiseRejectedResult => result.status === 'rejected');
    assert.equal(winners.length, 1);
    assert.equal(failures.length, 1);
    assert.match(String(failures[0]?.reason), /封存|用尽/);
  } finally {
    await f.teardown();
  }
});

test('Archive 脱敏、盲审隔离与 dev 读取边界', async () => {
  // 确定性脱敏：PG 连接串、Bearer、API Key、密码赋值与用户目录路径。
  const dirty = [
    'dsn=postgresql://rsi:supersecret@db.internal:5432/aap',
    'Authorization: Bearer abcdefghijklmnop',
    'OPENAI=sk-live-abcdefgh12345678',
    'api_key: qwerty123456',
    'PATH=C:\\Users\\alice\\proj\\run.log',
    'home=/home/bob/work/cache',
    'mac=/Users/carol/Library/Logs',
    'inline secret=TOP-SECRET-VALUE inside text',
  ].join('\n');
  const clean = sanitizeArchiveText(dirty, ['TOP-SECRET-VALUE']);
  for (const leaked of [
    'supersecret', 'abcdefghijklmnop', 'sk-live-abcdefgh12345678',
    'qwerty123456', 'alice', 'bob', 'carol', 'TOP-SECRET-VALUE',
  ]) {
    assert.equal(clean.includes(leaked), false, leaked);
  }
  assert.ok(clean.includes('[REDACTED]'));
  assert.ok(clean.includes('<USER_PATH>'));
  // 少于 6 个字符的额外密钥不参与替换，避免误伤普通文本。
  assert.equal(sanitizeArchiveText('abc', ['abc']), 'abc');
  // 递归对象与数组一并脱敏。
  const sanitized = sanitizeArchiveObject({
    url: 'postgres://u:p@h/db',
    nested: { list: ['/home/zoe/x', 'password=hunter2'] },
    count: 3,
  });
  assert.equal(JSON.stringify(sanitized).includes('postgres://'), false);
  assert.equal(JSON.stringify(sanitized).includes('/home/zoe'), false);
  assert.equal(sanitized.count, 3);

  const root = await mkdtemp(join(tmpdir(), 'aap-archive-'));
  try {
    const archive = createRsiArchive(root, { secrets: ['TOP-SECRET-VALUE'], maxDevEntries: 3 });

    // 路径穿越与非法 id 一律拒绝。
    await assert.rejects(archive.writeDevTrace('../escape', { ok: true }), /运行 id/);
    await assert.rejects(archive.writeDevTrace('a/b', { ok: true }), /运行 id/);
    await assert.rejects(archive.writeDevTrace('..', { ok: true }), /运行 id/);

    // dev 归档写入前脱敏，读取只看到脱敏后的内容。
    const devPath = await archive.writeDevTrace('run-1', {
      note: 'postgres://u:p@h/db', secret: 'TOP-SECRET-VALUE', steps: 2,
    });
    assert.ok(devPath.endsWith(join('dev', 'run-1.json')));
    const dev = await archive.readDevArchive();
    assert.equal(dev.length, 1);
    assert.equal(dev[0].runId, 'run-1');
    assert.equal(dev[0].data.secret, '[REDACTED]');
    assert.equal(JSON.stringify(dev[0].data).includes('postgres://'), false);

    // 受保护明细与低比特判决分舱写入。
    const summary: BlindAggregateSummary = {
      runId: 'blind-1', partition: 'heldout', epochId: 'epoch-1', passedGate: true,
      passRateBand: '0.80-0.90', ciLowerPositive: true, nonInferior: true,
      computeVerdict: 'pass', at: '2026-11-21T00:00:00.000Z',
    };
    const paths = await archive.writeBlindAudit('heldout', 'blind-1', {
      taskId: 'secret-task', prompt: 'do not leak', trace: [{ step: 'x' }],
      logs: 'raw log line with password=hunter2',
    }, summary);
    assert.ok(paths.detailPath.includes(join('_restricted', 'heldout')));
    assert.ok(paths.summaryPath.includes(join('summaries', 'heldout')));
    const summaryRaw = await readFile(paths.summaryPath, 'utf8');
    for (const leaked of ['secret-task', 'do not leak', 'hunter2', 'raw log line']) {
      assert.equal(summaryRaw.includes(leaked), false, leaked);
    }
    const detailRaw = await readFile(paths.detailPath, 'utf8');
    assert.equal(detailRaw.includes('hunter2'), false, '明细同样必须脱敏');

    // 明细字段混入判决时直接抛错，不写任何文件。
    const leaky = { ...summary, runId: 'blind-2', taskId: 'task-x' } as unknown as BlindAggregateSummary;
    await assert.rejects(
      archive.writeBlindAudit('heldout', 'blind-2', { taskId: 'task-x' }, leaky),
      /明细字段.*taskId/,
    );
    await assert.rejects(
      archive.writeBlindAudit('ood', 'blind-3', { ok: true },
        { ...summary, runId: 'blind-3', partition: 'heldout' } as unknown as BlindAggregateSummary),
      /分区/,
    );
    await assert.rejects(archive.readBlindSummaries('dev' as never), /heldout 或 ood/);

    // 只有 summary 可读，且只含固定聚合字段。
    const summaries = await archive.readBlindSummaries('heldout');
    assert.deepEqual(summaries, [summary]);
    assert.deepEqual(Object.keys(summaries[0]).sort(), [
      'at', 'ciLowerPositive', 'computeVerdict', 'epochId', 'nonInferior',
      'partition', 'passRateBand', 'passedGate', 'runId',
    ]);
    assert.deepEqual(await archive.readBlindSummaries('ood'), []);

    // dev 读取绝不触达 heldout/ood，即使它们存在明细文件。
    await archive.writeDevTrace('run-2', { ok: true });
    const onlyDev = await archive.readDevArchive(10);
    assert.deepEqual(onlyDev.map(item => item.runId), ['run-2', 'run-1']);
    assert.equal(JSON.stringify(onlyDev).includes('secret-task'), false);

    // 条数上限淘汰最旧的 dev 归档，且不会删掉刚写入的那份。
    for (const id of ['run-3', 'run-4']) await archive.writeDevTrace(id, { ok: true });
    const capped = await archive.readDevArchive(10);
    assert.equal(capped.length, 3);
    assert.equal(capped.some(item => item.runId === 'run-4'), true);
    assert.equal(capped.some(item => item.runId === 'run-1'), false);
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('ReviewReceipt 保留平级 metrics，布尔检查门禁不放松', () => {
  const checks = { traceRetained: true, pathBound: true, receiptBound: true };
  const expected = {
    stage, workOrder, baseSha: base, candidateSha: candidate,
    recipeId: 'phase05-independent-v1', evaluator: 'rsi-eval',
  };
  const metrics = { passRate: 0.94, runs: 3 };
  const receipt: ReviewReceipt = {
    recipeId: 'phase05-independent-v1', workOrder, baseSha: base, candidateSha: candidate,
    evaluator: 'rsi-eval', checks, metrics, at: new Date().toISOString(),
  };
  assert.equal(verifyReview(receipt, expected), null, 'metrics 不影响通过判定');
  assert.match(verifyReview({ ...receipt, checks: { ...checks, pathBound: false } }, expected) ?? '', /未通过项/);
  assert.match(verifyReview({ ...receipt, checks: { traceRetained: true } }, expected) ?? '', /pathBound/);
  // 即使 metrics 全绿，缺证明依然失败。
  assert.match(verifyReview({
    ...receipt, checks: { traceRetained: true, pathBound: true, receiptBound: false },
    metrics: { note: 'looks fine' },
  }, expected) ?? '', /未通过项/);
  // 非布尔检查项仍被拒绝，metrics 不能顶替 checks。
  assert.match(verifyReview({
    ...receipt, checks: { ok: 'yes' } as never,
  }, expected) ?? '', /布尔/);

  const createdAt = new Date().toISOString();
  const record: ReviewRecord = {
    id: 'rsi-review:test:1', stage, workOrder, recipeId: 'phase05-independent-v1',
    evaluator: 'rsi-eval', state: 'passed', baseSha: base, candidateSha: candidate, attempt: 1,
    checks, receipt: { metrics, baselineChecks: checks }, reason: null, createdAt, updatedAt: createdAt,
  };
  const evidence = reviewEvidenceOf(record);
  assert.deepEqual(evidence.metrics, metrics);
  assert.deepEqual(evidence.baselineChecks, checks);
  assert.deepEqual(evidence.checks, checks);
  assert.equal(verifyReviewEvidence(evidence, { stage, workOrder, baseSha: base, candidateSha: candidate }), null);
  // 缺失或非对象的 metrics 不会产生字段，也不影响证据校验。
  assert.equal(reviewEvidenceOf({ ...record, receipt: {} }).metrics, undefined);
  assert.equal(reviewEvidenceOf({ ...record, receipt: { metrics: [1, 2] } }).metrics, undefined);
  assert.equal(reviewEvidenceOf({ ...record, receipt: null }).metrics, undefined);
  // 证据中的 metrics 不参与门禁：checks 仍须全绿。
  assert.notEqual(verifyReviewEvidence({ ...evidence, checks: { ...checks, pathBound: false } },
    { stage, workOrder, baseSha: base, candidateSha: candidate }), null);
});
