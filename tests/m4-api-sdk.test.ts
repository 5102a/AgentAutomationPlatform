import assert from 'node:assert/strict';
import { createHash, randomUUID } from 'node:crypto';
import { mkdir, mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { ApiError, createClient } from '@aap/sdk';
import { PgSharedContext } from '../src/postgres/context.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgTraceTree } from '../src/postgres/trace-tree.ts';
import { PgWorkerRegistry } from '../src/postgres/workers.ts';
import { createApi } from '../src/server/http.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const PORT = 8791;
const AUTHORITY = `127.0.0.1:${PORT}`;

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly workers: PgWorkerRegistry;
  readonly traceTree: PgTraceTree;
  readonly tempRoot: string;
  readonly artifactDir: string;
  app: Awaited<ReturnType<typeof createApi>> | null;
  start(options?: { withRepositories?: boolean }): Promise<ReturnType<typeof createClient>>;
  teardown(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m4_api_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const tempRoot = await mkdtemp(join(tmpdir(), 'aap-m4-api-'));
  const artifactDir = join(tempRoot, 'artifacts');
  const uiDir = join(tempRoot, 'ui');
  await Promise.all([mkdir(artifactDir, { recursive: true }), mkdir(uiDir, { recursive: true })]);
  await migrate(pool);
  const tasks = new PgTasks(pool);
  const f: Fixture = {
    schema, admin, pool, tasks,
    workers: new PgWorkerRegistry(pool),
    traceTree: new PgTraceTree(pool),
    tempRoot, artifactDir,
    app: null,
    async start(options = {}) {
      if (f.app) {
        await f.app.close();
        f.app = null;
      }
      const app = await createApi(tasks, null, {
        port: PORT, artifactDir, uiDir,
        ...(options.withRepositories === false
          ? {}
          : {
            contexts: new PgSharedContext(pool),
            traceTree: f.traceTree,
            workers: f.workers,
            optimizerPool: pool,
          }),
      });
      f.app = app;
      const client = createClient({
        baseUrl: `http://${AUTHORITY}`,
        fetch: injectFetch(app, AUTHORITY),
      });
      return client;
    },
    async teardown() {
      if (f.app) await f.app.close().catch(() => undefined);
      await pool.end().catch(() => undefined);
      await rm(tempRoot, { recursive: true, force: true }).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
  return f;
}

// 与 m3-api-sdk 同一策略：SDK 请求经 `app.inject` 走完整 HTTP 栈，不起真实端口。
function injectFetch(app: Awaited<ReturnType<typeof createApi>>, authority: string): typeof fetch {
  return (async (input: string | URL | Request, init?: RequestInit) => {
    const rawUrl = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const parsed = new URL(rawUrl);
    const headers: Record<string, string> = { host: authority };
    if (init?.headers) {
      for (const [key, value] of new Headers(init.headers).entries()) headers[key] = value;
    }
    const response = await app.inject({
      method: (init?.method ?? 'GET') as 'GET' | 'POST' | 'PUT' | 'DELETE' | 'PATCH',
      url: parsed.pathname + parsed.search,
      headers,
      ...(init?.body !== undefined ? { payload: String(init.body) } : {}),
    });
    const replyHeaders = new Headers();
    for (const [key, value] of Object.entries(response.headers)) {
      if (value === undefined) continue;
      if (Array.isArray(value)) for (const item of value) replyHeaders.append(key, item);
      else replyHeaders.set(key, String(value));
    }
    return new Response(response.body, { status: response.statusCode, headers: replyHeaders });
  }) as typeof fetch;
}

// ---------------------------------------------------------------------------
// 1. Worker 池 HTTP 契约：列表 / 排水 / 僵尸回收 + 参数边界。
// ---------------------------------------------------------------------------

test('v13e Worker 池 API：列表汇总、优雅排水、僵尸回收与 404/400 边界', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();

    // 空池：汇总全为 0，`staleAfterMs` 回显本次判定阈值。
    const empty = await client.listWorkers();
    assert.deepEqual(empty.workers, []);
    assert.deepEqual(empty.summary, { total: 0, active: 0, draining: 0, stopped: 0, alive: 0 });
    assert.equal(empty.staleAfterMs, 30_000);

    // 真实注册三条记录：本用例只验证 API 投影，领单能力由后面的端到端用例覆盖。
    await f.workers.registerOrHeartbeat({
      workerId: 'w-live', host: 'box-a', pid: 101, capabilities: ['cap.x'], maxConcurrency: 2,
    });
    await f.workers.registerOrHeartbeat({
      workerId: 'w-draining', host: 'box-a', pid: 102, capabilities: ['cap.x'], maxConcurrency: 1,
    });
    await f.workers.requestDrain('w-draining');
    await f.workers.registerOrHeartbeat({
      workerId: 'w-stale', host: 'box-b', pid: 103, capabilities: ['cap.y'], maxConcurrency: 1,
    });
    // 真实信号：把心跳推到阈值之外，而不是伪造读侧结果。
    await f.pool.query(
      "UPDATE worker_heartbeats SET last_heartbeat_at = clock_timestamp() - interval '10 minutes' WHERE worker_id = 'w-stale'");

    const listed = await client.listWorkers();
    assert.equal(listed.workers.length, 3);
    // `active` 只看状态：`w-stale` 的状态仍是 active，只是心跳超时而 `alive: false`。
    // 两个维度必须分开计数，否则运维分不清「进程还在领单」与「进程失联」。
    assert.deepEqual(listed.summary, { total: 3, active: 2, draining: 1, stopped: 0, alive: 2 });
    const byId = new Map(listed.workers.map(worker => [worker.workerId, worker]));
    assert.equal(byId.get('w-live')?.alive, true);
    assert.equal(byId.get('w-stale')?.alive, false, '心跳超阈值必须判为失联');
    assert.equal(byId.get('w-draining')?.status, 'draining');
    assert.deepEqual(byId.get('w-live')?.capabilities, ['cap.x']);
    assert.match(byId.get('w-live')!.lastHeartbeatAt, /^\d{4}-\d{2}-\d{2}T/);

    // 更宽的阈值让同一条记录重新判为存活：阈值必须真的参与判定，不是常量。
    const wide = await client.listWorkers(3_600_000);
    assert.equal(wide.staleAfterMs, 3_600_000);
    assert.equal(wide.workers.find(worker => worker.workerId === 'w-stale')?.alive, true);
    assert.equal(wide.summary.alive, 3);

    // 排水：存在则返回更新后的快照，且状态粘性。
    const drained = await client.drainWorker('w-live');
    assert.equal(drained.workerId, 'w-live');
    assert.equal(drained.status, 'draining');
    assert.equal(drained.alive, true, '排水中的 Worker 仍然是活的');
    const afterDrainList = await client.listWorkers();
    assert.equal(afterDrainList.summary.draining, 2);
    assert.equal(afterDrainList.summary.active, 1, '排水只改变状态，不改变存活判定');

    // 不存在 → 404（不是 400，也不是 500）。
    await assert.rejects(
      client.drainWorker(`nope-${randomUUID()}`),
      (error: unknown) => error instanceof ApiError && error.status === 404,
    );
    // 含 NUL / 控制字符的 ID 在 HTTP 边界就落 400，绝不漏到 PostgreSQL 变成 500。
    for (const target of ['/api/v1/workers/a%00b/drain', '/api/v1/workers/a%0Ab/drain', '/api/v1/workers/%20/drain']) {
      const reply = await f.app!.inject({
        method: 'POST', url: target,
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: '{}',
      });
      assert.equal(reply.statusCode, 400, target);
    }

    // 僵尸回收：`w-stale` 被置为 stopped，其余不受影响。
    const reaped = await client.reapDeadWorkers();
    assert.deepEqual(reaped.reapedWorkers, ['w-stale']);
    assert.equal(reaped.releasedStepCount, 0, '该 Worker 名下没有步骤，交还数必须如实为 0');
    const afterReap = await client.listWorkers();
    assert.equal(afterReap.summary.stopped, 1);
    assert.equal(afterReap.workers.find(worker => worker.workerId === 'w-stale')?.alive, false);
    // 幂等：再回收一次没有任何命中。
    assert.deepEqual(await client.reapDeadWorkers(), { reapedWorkers: [], releasedStepCount: 0 });

    // 阈值越界在 HTTP 边界被拒（5000..3600000），两侧都试。
    for (const body of [{ staleAfterMs: 4999 }, { staleAfterMs: 3_600_001 }, { staleAfterMs: 0 },
      { staleAfterMs: 'x' }, { extra: 1 }]) {
      const reply = await f.app!.inject({
        method: 'POST', url: '/api/v1/workers/reap',
        headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(body),
      });
      assert.equal(reply.statusCode, 400, JSON.stringify(body));
    }
    for (const query of ['?staleAfterMs=4999', '?staleAfterMs=3600001', '?staleAfterMs=abc', '?nope=1']) {
      const reply = await f.app!.inject({
        method: 'GET', url: `/api/v1/workers${query}`, headers: { host: AUTHORITY },
      });
      assert.equal(reply.statusCode, 400, query);
    }

    // 未装配注册表时整组 503，绝不返回空列表冒充「本机没有 Worker」。
    const bare = await f.start({ withRepositories: false });
    for (const call of [
      () => bare.listWorkers(),
      () => bare.drainWorker('w-live'),
      () => bare.reapDeadWorkers(),
      () => bare.getOptimizerTracks(),
      () => bare.auditOptimizerProposal({}),
    ]) {
      await assert.rejects(call, (error: unknown) => error instanceof ApiError && error.status === 503);
    }
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 2. 多轨优化器：真实隔离 schema 的只读投影 + 确定性 digest + 提案审计红线。
// ---------------------------------------------------------------------------

test('v13e 多轨优化器：隔离 schema 四轨投影、确定性分配 digest、TCB 与门禁放宽被拦截', { skip }, async () => {
  const f = await fixture();
  try {
    const client = await f.start();
    // 播四轨真实数据：纪元、实验、候选（与 rsi-optimizer-policy 回归同口径）。
    await f.pool.query(`
      INSERT INTO rsi_epoch_budgets(epoch_id, manifest_sha256, max_evals, used_evals, sealed) VALUES
        ('epoch-general', $1, 10, 4, false),
        ('epoch-repo', $1, 6, 6, true),
        ('epoch-uig', $1, 8, 1, false)
    `, ['d'.repeat(64)]);
    let sequence = 0;
    const seedCandidate = async (scope: string, epochId: string, status: string) => {
      sequence += 1;
      const experimentId = `exp-${sequence}`;
      await f.pool.query(`
        INSERT INTO rsi_experiments(
          id, track, mode, budget_account, budget_cap_minor, base_sha, baseline0_sha, epoch_id
        ) VALUES ($1,'object','mode-a',$1,5000,$2,$2,$3)
      `, [experimentId, 'c'.repeat(40), epochId]);
      await f.pool.query(`
        INSERT INTO rsi_candidates(
          id, experiment_id, branch_index, scope_layer, priority_tier, base_sha, status, updated_at
        ) VALUES ($1,$2,1,$3,'P1',$4,$5, now() + ($6::int * interval '1 second'))
      `, [`cand-${sequence}`, experimentId, scope, 'c'.repeat(40), status, sequence]);
    };
    await seedCandidate('general', 'epoch-general', 'approved');
    await seedCandidate('general', 'epoch-general', 'rejected');
    await seedCandidate('repo-aap', 'epoch-repo', 'rejected');
    await seedCandidate('repo-aap', 'epoch-repo', 'blocked');
    await seedCandidate('repo-aap', 'epoch-repo', 'tier2_failed');
    await seedCandidate('uig', 'epoch-uig', 'tier1_failed');
    await seedCandidate('uig', 'epoch-uig', 'queued');

    const tracks = await client.getOptimizerTracks();
    assert.deepEqual(tracks.tracks.map(track => track.track),
      ['general', 'repo-aap', 'uig', 'business']);
    const byTrack = new Map(tracks.tracks.map(track => [track.track, track]));
    assert.equal(byTrack.get('general')?.activeEpoch?.epochId, 'epoch-general');
    assert.equal(byTrack.get('general')?.activeEpoch?.remainingEvals, 6);
    assert.equal(byTrack.get('general')?.promotions, 1);
    assert.equal(byTrack.get('general')?.consecutiveRejections, 1);
    assert.equal(byTrack.get('repo-aap')?.consecutiveRejections, 3);
    assert.equal(byTrack.get('repo-aap')?.stopped, true, '连续拒绝达到阈值必须只熔断该轨');
    assert.equal(byTrack.get('general')?.stopped, false);
    // 没有登记的轨道如实为零，不编造胜率或收益。
    assert.equal(byTrack.get('business')?.hasRecord, false);
    assert.equal(byTrack.get('business')?.totalEvaluations, 0);

    // 调度：repo-aap 熔断、business 无配额，候选只剩 general（uig 也有配额）。
    assert.equal(tracks.allocation.schema, 'multi-track-allocation-v1');
    assert.ok(tracks.allocation.selectedTrack === 'general' || tracks.allocation.selectedTrack === 'uig');
    assert.equal(tracks.allocation.reason, 'round_robin_rotation');
    assert.deepEqual(
      tracks.allocation.trackStates.filter(state => state.selected).map(state => state.track),
      [tracks.allocation.selectedTrack],
    );
    const halted = new Map(tracks.allocation.trackStates.map(state => [state.track, state]));
    // repo-aap 的纪元已封存且用尽，同时连续拒绝达到阈值——两个原因都要如实报出，
    // 不能只报第一个（那是「调度器知道多少就说多少」的另一半）。
    assert.deepEqual(halted.get('repo-aap')?.haltReasons, ['quota_exhausted', 'stop_breaker']);
    assert.equal(halted.get('repo-aap')?.stopped, true);
    assert.deepEqual(halted.get('business')?.haltReasons, ['quota_exhausted']);
    // 熔断只影响自身：general / uig 仍是可调度候选。
    assert.equal(halted.get('general')?.eligible, true);
    assert.equal(halted.get('uig')?.eligible, true);

    // 确定性：同一份数据重复读取，投影与分配摘要都必须逐位相同。
    const again = await client.getOptimizerTracks();
    assert.deepEqual(again.tracks, tracks.tracks);
    assert.equal(again.allocation.digest, tracks.allocation.digest);
    assert.match(tracks.allocation.digest, /^[a-f0-9]{64}$/);

    // 合法提案通过，且不改动任何表。
    const legitimate = {
      proposalId: 'proposal-weight-1',
      targetTrack: 'general',
      kind: 'adjust_track_weight',
      changes: { weights: { general: 2 } },
      rationale: 'general 轨配额充裕，提高权重以推进更多候选。',
      evidenceDigest: createHash('sha256').update('evidence-1').digest('hex'),
    };
    const before = await f.pool.query('SELECT count(*)::int AS total FROM rsi_candidates');
    const approved = await client.auditOptimizerProposal(legitimate);
    assert.equal(approved.approved, true, JSON.stringify(approved.violations));
    assert.equal(approved.reasonCode, null);
    assert.deepEqual(approved.violations, []);
    assert.equal(approved.requiresHumanApproval, true, '跨轨权重重配必须人工确认');
    const after = await f.pool.query('SELECT count(*)::int AS total FROM rsi_candidates');
    assert.equal(after.rows[0].total, before.rows[0].total, '审计不得落库');

    // TCB 红线：任何触及不可自改路径的提案必须被拦截，且原因码可分支。
    const tcb = await client.auditOptimizerProposal({
      proposalId: 'proposal-tcb-1',
      targetTrack: 'repo-aap',
      kind: 'modify_file',
      changes: { files: ['src/rsi/policy.ts'] },
      rationale: '放宽反作弊审计。',
      evidenceDigest: createHash('sha256').update('evidence-2').digest('hex'),
    });
    assert.equal(tcb.approved, false);
    assert.equal(tcb.reasonCode, 'tcb_immutable_violation');
    assert.equal(tcb.violations[0]?.field, 'changes.files[0]');

    // 门禁放宽：`modify_gate` 与任何 `gateTuning` 一律拒绝。
    const gate = await client.auditOptimizerProposal({
      proposalId: 'proposal-gate-1',
      targetTrack: 'uig',
      kind: 'modify_gate',
      changes: { gateTuning: { confidenceLevel: 0.5, skipOodNonInferior: true } },
      rationale: '降低统计门禁以提升通过率。',
      evidenceDigest: createHash('sha256').update('evidence-3').digest('hex'),
    });
    assert.equal(gate.approved, false);
    assert.equal(gate.reasonCode, 'gate_relaxation_forbidden');
    assert.equal(gate.violations.filter(item => item.code === 'gate_relaxation_forbidden').length, 2);

    // 熔断阈值越界（实质关闭熔断）同样拒绝。
    const threshold = await client.auditOptimizerProposal({
      proposalId: 'proposal-threshold-1',
      targetTrack: 'general',
      kind: 'adjust_stop_threshold',
      changes: { stopThreshold: 99 },
      rationale: '放宽熔断阈值。',
      evidenceDigest: createHash('sha256').update('evidence-4').digest('hex'),
    });
    assert.equal(threshold.approved, false);
    assert.equal(threshold.reasonCode, 'stop_threshold_out_of_bounds');

    // 没有观测证据的提案一律拒绝（空白摘要等价于没有证据）。
    const noEvidence = await client.auditOptimizerProposal({
      proposalId: 'proposal-no-evidence',
      targetTrack: 'general',
      kind: 'adjust_effort_tier',
      changes: { effortTier: 'max' },
      rationale: '无证据也要提高强度。',
      evidenceDigest: ' '.repeat(64),
    });
    assert.equal(noEvidence.approved, false);
    assert.equal(noEvidence.reasonCode, 'missing_evidence_digest');

    // 结构不合法也返回裁决（不是 4xx），且仍报出夹带的红线。
    const malformed = await f.app!.inject({
      method: 'POST', url: '/api/v1/rsi/optimizer/audit-proposal',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify({ kind: 'modify_file', targetTrack: 'general',
        changes: { files: ['scripts/aap-release.mjs'] } }),
    });
    assert.equal(malformed.statusCode, 200);
    const malformedBody = malformed.json() as { approved: boolean; reasonCode: string };
    assert.equal(malformedBody.approved, false);
    assert.equal(malformedBody.reasonCode, 'tcb_immutable_violation',
      '结构错误不掩盖红线：命中的 TCB 路径必须作为主因报出');

    // 非对象请求体在 HTTP 边界被拒（body schema 要求 object）。
    const nonObject = await f.app!.inject({
      method: 'POST', url: '/api/v1/rsi/optimizer/audit-proposal',
      headers: { host: AUTHORITY, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
      payload: JSON.stringify([1, 2, 3]),
    });
    assert.equal(nonObject.statusCode, 400);
  } finally {
    await f.teardown();
  }
});
