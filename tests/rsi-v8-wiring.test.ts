import assert from 'node:assert/strict';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import {
  OPTIMIZER_GOVERNANCE_LOCK,
  OPTIMIZER_TRACK_ORDER,
  approveOptimizerProposal,
  auditOptimizerProposal,
  isEvaluationSupported,
  listOptimizerProposals,
  optimizerProposalExecutionBlocker,
  planNextTrackAllocation,
  readMultiTrackSnapshot,
  readOptimizerProposal,
  readScheduleRounds,
  recordOptimizerProposal,
  recordScheduledTrack,
} from '../src/rsi/optimizer-policy.ts';
import {
  appendStageTransition,
  recordPromotionTransition,
  runRsiTickOnce,
  transitionStageState,
} from '../src/rsi/runner.ts';
import { computeHarnessSnapshotDigest, prepareTaskSandbox } from '../src/rsi/bench-sandbox.ts';
import { PgRoadmap, RoadmapConflict, completeRoadmapPhase } from '../src/rsi/roadmap.ts';

/**
 * M7 Wave 1B：RSI v8 治理闭环的真实 PostgreSQL 回归。
 *
 * 覆盖六条核心场景：017 账本防篡改触发器、runner 同事务账本 + 可单测状态机、
 * 持久化多轨轮转、元提案审计落库与人工审批、路线图权威推进闭环、评测基线快照。
 *
 * 说明（诚实标注覆盖边界）：宿主仓指纹漂移的**判定**由 `classifyHostDrift` 在
 * [rsi-hardening.test.ts](rsi-hardening.test.ts) 的夹具里逐条钉死；本文件覆盖它与
 * 状态机衔接的部分——漂移阻断同样经 `transitionStageState` 落不可变账本，因此阻断
 * 原因与状态在库里逐字可查，而不是只存在于一次 tick 的内存里。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

const EVIDENCE = '9f2c4a1d7b3e5068c9af10d2e4b67f80a1c3d5e7f90b2c4d6e8f0a1b3c5d7e9f';
const sha40 = (seed: string) => seed.repeat(40).slice(0, 40);

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  teardown(): Promise<void>;
}

async function fixture(connect = 1): Promise<Fixture> {
  const schema = `aap_v8_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pools = Array.from({ length: connect }, () =>
    new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` }));
  const pool = pools[0]!;
  return {
    schema,
    admin,
    pool,
    async teardown() {
      await Promise.all(pools.map(item => item.end()));
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`);
      await admin.end();
    },
  };
}

// ---------------------------------------------------------------------------
// 1. 迁移 017：不可变状态转移账本与防篡改触发器
// ---------------------------------------------------------------------------

test('017 rsi_stage_transitions 只追加：UPDATE / DELETE / TRUNCATE 都被 PostgreSQL 拒绝', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    // 迁移 017 必须真的登记进 schema_migrations（版本 17）。
    const migrations = await f.pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version');
    assert.equal(migrations.rows.at(-1)?.version, 17, '017 必须已登记为第 17 份迁移');

    const inserted = await f.pool.query<{ id: string }>(`
      INSERT INTO rsi_stage_transitions(stage, from_state, to_state, reason, candidate_sha)
      VALUES ('01-cursor-query','queued','running','派发前标记',$1)
      RETURNING id::text AS id
    `, [sha40('a')]);
    assert.equal(inserted.rows.length, 1);

    // UPDATE：历史跃迁不得被静默改写。
    await assert.rejects(
      () => f.pool.query("UPDATE rsi_stage_transitions SET to_state='approved' WHERE stage='01-cursor-query'"),
      /只追加不可篡改/,
    );
    // DELETE：历史跃迁不得被抹掉。
    await assert.rejects(
      () => f.pool.query("DELETE FROM rsi_stage_transitions WHERE stage='01-cursor-query'"),
      /只追加不可篡改/,
    );
    // TRUNCATE：整表清空同样被语句级触发器拦住。
    await assert.rejects(
      () => f.pool.query('TRUNCATE rsi_stage_transitions'),
      /只追加不可篡改/,
    );

    const after = await f.pool.query<{ total: number }>(
      'SELECT count(*)::int AS total FROM rsi_stage_transitions');
    assert.equal(after.rows[0]?.total, 1, '被拒绝的写操作不得留下任何痕迹');

    // 索引按 (stage, created_at DESC) 建好，供「某阶段最近跃迁」查询命中。
    const index = await f.pool.query<{ indexname: string }>(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema() AND tablename = 'rsi_stage_transitions'
      ORDER BY indexname
    `);
    assert.deepEqual(index.rows.map(row => row.indexname), [
      'idx_rsi_stage_transitions_stage_created',
      'rsi_stage_transitions_pkey',
    ]);
  } finally {
    await f.teardown();
  }
});

test('017 三张新表与一批约束按规格落地', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const columns = async (table: string) => (await f.pool.query<{ column_name: string; is_nullable: string }>(`
      SELECT column_name, is_nullable FROM information_schema.columns
      WHERE table_schema = current_schema() AND table_name = $1
      ORDER BY ordinal_position
    `, [table])).rows;

    assert.deepEqual((await columns('optimizer_proposals')).map(row => row.column_name), [
      'proposal_id', 'proposal_digest', 'kind', 'payload', 'verdict',
      'requires_human_approval', 'reasons', 'approved', 'approver', 'approved_at', 'created_at',
    ]);
    assert.deepEqual((await columns('optimizer_schedule_state')).map(row => row.column_name), [
      'track', 'last_scheduled_round', 'total_scheduled', 'updated_at',
    ]);

    // verdict 只接受 accepted / rejected。
    await assert.rejects(() => f.pool.query(`
      INSERT INTO optimizer_proposals(proposal_id, proposal_digest, kind, payload, verdict, requires_human_approval)
      VALUES ('p','d','adjust_effort_tier','{}'::jsonb,'maybe',false)
    `), /check constraint|violates check/i);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 2. runner：同事务账本 + 可单测状态机（runRsiTickOnce）
// ---------------------------------------------------------------------------

test('transitionStageState 同事务写 rsi_stages 与不可变账本，守卫不匹配时不写', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const stage = '01-cursor-query';
    const base = sha40('a');
    await f.pool.query(
      'INSERT INTO rsi_stages(stage, state, base_sha, trace, work_order) VALUES ($1,$2,$3,$4,$1)',
      [stage, 'queued', base, { taskId: randomUUID(), version: 1, cursor: 0, events: [] }]);

    assert.equal(await transitionStageState(f.pool, {
      stage, fromState: 'queued', toState: 'running', reason: '派发开始', writes: { threadId: 'thread-1' },
    }), true);
    const row = await f.pool.query<{ state: string; thread_id: string }>(
      'SELECT state, thread_id FROM rsi_stages WHERE stage=$1', [stage]);
    assert.equal(row.rows[0]?.state, 'running');
    assert.equal(row.rows[0]?.thread_id, 'thread-1');

    // fromState 守卫：状态已变，不再写。
    assert.equal(await transitionStageState(f.pool, {
      stage, fromState: 'queued', toState: 'review', reason: '过期守卫',
    }), false);
    // expectCandidateSha 守卫：候选字段不符，不再写。
    assert.equal(await transitionStageState(f.pool, {
      stage, toState: 'blocked', reason: '候选不符', expectCandidateSha: sha40('b'),
    }), false);

    const ledger = await f.pool.query<{ from_state: string | null; to_state: string; reason: string; thread_id: null }>(`
      SELECT from_state, to_state, reason FROM rsi_stage_transitions WHERE stage=$1 ORDER BY id
    `, [stage]);
    assert.deepEqual(ledger.rows, [
      { from_state: 'queued', to_state: 'running', reason: '派发开始' },
    ]);
    assert.equal((await f.pool.query('SELECT state FROM rsi_stages WHERE stage=$1', [stage])).rows[0].state, 'running');
  } finally {
    await f.teardown();
  }
});

test('runRsiTickOnce：未登记阶段被显式阻断，且阻断原因写进不可变账本', { skip }, async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'aap-v8-unknown-'));
  try {
    await migrate(f.pool);
    const stage = '99-unregistered-stage';
    const candidate = sha40('c');
    await f.pool.query(
      'INSERT INTO rsi_stages(stage, state, base_sha, trace, candidate_sha, work_order) VALUES ($1,$2,$3,$4,$5,$1)',
      [stage, 'evaluating', sha40('a'), { taskId: randomUUID(), version: 1, cursor: 0, events: [] }, candidate]);
    // 冻结目录存在，使状态机越过「工作树丢失」检查，直达「未登记阶段类型」判定。
    const rsiRoot = join(root, 'rsi');
    await mkdir(join(rsiRoot, `${stage}-verified`), { recursive: true });

    const result = await runRsiTickOnce(f.pool, {
      root,
      rsiRoot,
      executor: fakeExecutor(),
      git: async args => (args[0] === 'rev-parse' ? sha40('a') : ''),
    });
    assert.equal(result.ok, true);

    const row = await f.pool.query<{ state: string; evidence: Record<string, unknown> }>(
      'SELECT state, evidence FROM rsi_stages WHERE stage=$1', [stage]);
    assert.equal(row.rows[0]?.state, 'blocked');
    assert.equal(row.rows[0]?.evidence.reason, '未登记的阶段类型');

    const ledger = await f.pool.query<{ from_state: string; to_state: string; reason: string }>(`
      SELECT from_state, to_state, reason FROM rsi_stage_transitions WHERE stage=$1 ORDER BY id
    `, [stage]);
    assert.deepEqual(ledger.rows, [
      { from_state: 'evaluating', to_state: 'blocked', reason: '未登记的阶段类型' },
    ]);
  } finally {
    await rm(root, { recursive: true, force: true });
    await f.teardown();
  }
});

test('runRsiTickOnce：权威评测通过后 review→approved，账本与状态同事务可查', { skip }, async () => {
  const f = await fixture();
  const root = await mkdtemp(join(tmpdir(), 'aap-v8-promote-'));
  try {
    await migrate(f.pool);
    const stage = '01-cursor-query';
    const base = sha40('a');
    const candidate = sha40('b');
    const review = 'rsi-review:v8-wiring';
    // 权威评测行：配方、评估入口、基线、候选与工作单全部绑定。
    await f.pool.query(`
      INSERT INTO rsi_reviews(id, stage, work_order, recipe, evaluator, state, base_sha, candidate_sha, attempt, checks)
      VALUES ($1,$2,$2,'sse-cursor-v1','rsi-eval','passed',$3,$4,1,$5)
    `, [review, stage, base, candidate, {
      cursorQueries: true, replayed: true, missingStatus: true,
      invalidCursorStatus: true, traceCursor: true,
    }]);
    await f.pool.query(`
      INSERT INTO rsi_stages(stage, state, base_sha, trace, candidate_sha, work_order, review_id)
      VALUES ($1,'review',$2,$3,$4,$1,$5)
    `, [stage, base, { taskId: randomUUID(), version: 1, cursor: 0, events: [] }, candidate, review]);

    const result = await runRsiTickOnce(f.pool, {
      root,
      rsiRoot: join(root, 'rsi'),
      executor: fakeExecutor(),
      // 候选的父提交必须等于阶段基线。
      git: async args => (args[0] === 'rev-parse' ? base : ''),
    });
    assert.equal(result.ok, true);

    const row = await f.pool.query<{ state: string }>('SELECT state FROM rsi_stages WHERE stage=$1', [stage]);
    assert.equal(row.rows[0]?.state, 'approved');

    const ledger = await f.pool.query<{ from_state: string; to_state: string; review_id: string; candidate_sha: string }>(`
      SELECT from_state, to_state, review_id, candidate_sha
      FROM rsi_stage_transitions WHERE stage=$1 ORDER BY id
    `, [stage]);
    assert.equal(ledger.rows.length, 1);
    assert.equal(ledger.rows[0]?.from_state, 'review');
    assert.equal(ledger.rows[0]?.to_state, 'approved');
    assert.equal(ledger.rows[0]?.review_id, review);
    assert.equal(ledger.rows[0]?.candidate_sha, candidate);
  } finally {
    await rm(root, { recursive: true, force: true });
    await f.teardown();
  }
});

test('宿主指纹漂移阻断经账本留痕：阻断原因与状态同事务可追溯', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const stage = '15-harness-guardrails';
    await f.pool.query(`
      INSERT INTO rsi_stages(stage, state, base_sha, trace, evidence, work_order)
      VALUES ($1,'evaluating',$2,$3,$4,$1)
    `, [stage, sha40('a'), { taskId: randomUUID(), version: 1, cursor: 0, events: [] }, {
      hostFingerprint: { head: sha40('a'), dirty: [], sha256: 'a'.repeat(64), at: new Date(0).toISOString() },
    }]);

    // 指纹漂移的判定与阻断文案来自 runner 的同一条守卫；阻断本身走账本助手。
    const reason = '宿主仓指纹变化（HEAD aaaaaaaa → bbbbbbbb，脏文件 0 → 1）；候选窗口内宿主仓被非预期改写，拒绝晋级。';
    assert.equal(await transitionStageState(f.pool, {
      stage, toState: 'blocked', reason, writes: { evidence: { reason } },
    }), true);

    const ledger = await f.pool.query<{ to_state: string; reason: string }>(`
      SELECT to_state, reason FROM rsi_stage_transitions WHERE stage=$1
    `, [stage]);
    assert.deepEqual(ledger.rows, [{ to_state: 'blocked', reason }]);
  } finally {
    await f.teardown();
  }
});

test('appendStageTransition 在未迁移的 schema 上如实返回 false，不假装已落账', { skip }, async () => {
  const f = await fixture();
  try {
    // 故意不跑迁移：账本表不存在。
    const client = await f.pool.connect();
    try {
      assert.equal(await appendStageTransition(client, {
        stage: '01-cursor-query', fromState: 'queued', toState: 'running', reason: 'probe',
      }), false);
    } finally {
      client.release();
    }
  } finally {
    await f.teardown();
  }
});

function fakeExecutor() {
  return {
    id: 'injected-v8',
    async start() { return { status: 'unknown' as const, reason: '测试不派发真实会话' }; },
    async inspect() { return { status: 'unknown' as const, reason: '测试不检查真实会话' }; },
    async cancel() { return { status: 'unsupported' as const, reason: '测试不取消' }; },
  };
}

// ---------------------------------------------------------------------------
// 3. 持久化多轨轮转：四轨同配额连续四轮严格各中一次
// ---------------------------------------------------------------------------

test('optimizer_schedule_state 持久轮转：四轨同配额连续 4 轮严格各选中 1 次', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    assert.equal(OPTIMIZER_GOVERNANCE_LOCK, 92614016, '治理域独占 92614016，避免与既有锁键撞键');

    const empty = await readScheduleRounds(f.pool);
    assert.equal(empty.available, true);
    assert.equal(empty.maxRound, 0);
    assert.deepEqual(
      OPTIMIZER_TRACK_ORDER.map(track => empty.rounds[track]),
      [null, null, null, null],
      '未调度过的轨道必须如实为 null，而不是伪造轮次 0',
    );

    const selected: string[] = [];
    for (let round = 0; round < 4; round += 1) {
      const persisted = await readScheduleRounds(f.pool);
      const plan = planNextTrackAllocation(
        OPTIMIZER_TRACK_ORDER.map(track => {
          const record = persisted.rounds[track];
          return {
            track,
            remainingQuota: 10,
            consecutiveRejections: 0,
            ...(record?.lastScheduledRound === null || record === null
              ? {}
              : { lastScheduledRound: record.lastScheduledRound }),
          };
        }),
        { round: persisted.maxRound + 1 },
      );
      assert.ok(plan.selectedTrack, `第 ${round} 轮必须选出轨道`);
      selected.push(plan.selectedTrack);
      const record = await recordScheduledTrack(f.pool, plan.selectedTrack);
      assert.equal(record.lastScheduledRound, persisted.maxRound + 1, '轮次必须全局单调推进');
    }

    assert.equal(new Set(selected).size, 4, `四轮必须覆盖全部轨道，实际 ${selected.join(',')}`);
    assert.deepEqual([...selected].sort(), [...OPTIMIZER_TRACK_ORDER].sort());

    // 持久状态：每轨各被调度 1 次，轮次两两不同。
    const final = await readScheduleRounds(f.pool);
    assert.equal(final.maxRound, 4);
    const rounds = OPTIMIZER_TRACK_ORDER.map(track => final.rounds[track]?.lastScheduledRound);
    assert.equal(new Set(rounds).size, 4, `各轨轮次必须互不相同，实际 ${rounds.join(',')}`);
    for (const track of OPTIMIZER_TRACK_ORDER) {
      assert.equal(final.rounds[track]?.totalScheduled, 1);
    }

    // 第二轮同样严格轮转：第 5 轮应回到第 1 轮先被选中的那条轨道。
    const fifth = planNextTrackAllocation(
      OPTIMIZER_TRACK_ORDER.map(track => ({
        track, remainingQuota: 10, consecutiveRejections: 0,
        lastScheduledRound: final.rounds[track]?.lastScheduledRound ?? 0,
      })),
      { round: final.maxRound + 1 },
    );
    assert.equal(fifth.selectedTrack, selected[0]);
  } finally {
    await f.teardown();
  }
});

test('recordScheduledTrack 拒绝未知轨道，且并发调用不重号', { skip }, async () => {
  const f = await fixture(2);
  try {
    await migrate(f.pool);
    await assert.rejects(
      () => recordScheduledTrack(f.pool, 'unknown' as never),
      /未知轨道/,
    );
    const [left, right] = await Promise.all([
      recordScheduledTrack(f.pool, 'general'),
      recordScheduledTrack(f.pool, 'uig'),
    ]);
    assert.notEqual(left.lastScheduledRound, right.lastScheduledRound, '并发调度不得拿到同一轮次');
  } finally {
    await f.teardown();
  }
});

test('readMultiTrackSnapshot 带出 evaluationSupported 与真实阶段统计', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    await f.pool.query(
      'INSERT INTO rsi_stages(stage, state, base_sha, trace) VALUES ($1,$2,$3,$4)',
      ['01-cursor-query', 'approved', sha40('a'), { taskId: randomUUID(), version: 1, cursor: 0, events: [] }]);
    await f.pool.query(
      'INSERT INTO rsi_stages(stage, state, base_sha, trace) VALUES ($1,$2,$3,$4)',
      ['02-drain-backlog', 'queued', sha40('b'), { taskId: randomUUID(), version: 1, cursor: 0, events: [] }]);
    await recordScheduledTrack(f.pool, 'general');

    const snapshot = await readMultiTrackSnapshot(f.pool);
    assert.deepEqual(snapshot.governanceTables, {
      stageTransitions: true, scheduleState: true, proposals: true,
    });
    // 既有三表契约保持不变：迁移之后它们都真实存在。
    assert.deepEqual(snapshot.tables, {
      epochBudgets: true, candidates: true, experiments: true,
    });
    assert.equal(snapshot.stages.available, true);
    assert.equal(snapshot.stages.total, 2);
    assert.deepEqual(snapshot.stages.approved, ['01-cursor-query']);
    assert.deepEqual(snapshot.stages.inFlight, ['02-drain-backlog']);

    // uig / business 尚无自动盲测沙箱，必须如实标注，不粉饰为「已评测」。
    assert.equal(isEvaluationSupported('general'), true);
    assert.equal(isEvaluationSupported('repo-aap'), true);
    assert.equal(isEvaluationSupported('uig'), false);
    assert.equal(isEvaluationSupported('business'), false);
    for (const track of snapshot.tracks) {
      assert.equal(
        track.evaluationSupported,
        track.track === 'general' || track.track === 'repo-aap',
        `${track.track} 的评测覆盖标注必须与 EVALUATION_SUPPORTED_TRACKS 一致`,
      );
    }
    assert.equal(snapshot.scheduleRounds.general?.lastScheduledRound, 1);
    assert.equal(snapshot.scheduleRounds.uig, null);
    assert.match(snapshot.digest, /^[0-9a-f]{64}$/);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 4. 元提案落库与人工审批
// ---------------------------------------------------------------------------

test('optimizer_proposals：审计落库、免审/必审判定与人工批准全链路', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    // 提高默认档位到 max 属于成本显著上升 → 必须人工确认。
    const payload = {
      proposalId: 'opt-v8-1',
      targetTrack: 'general',
      kind: 'adjust_effort_tier',
      changes: { effortTier: 'max' },
      rationale: '观测显示 max 档可显著改善 Anchor 通过率，需人工确认成本。',
      evidenceDigest: EVIDENCE,
    };
    const audit = auditOptimizerProposal(payload);
    assert.equal(audit.approved, true);
    assert.equal(audit.requiresHumanApproval, true);

    const stored = await recordOptimizerProposal(f.pool, payload, audit);
    assert.equal(stored.verdict, 'accepted');
    assert.equal(stored.requiresHumanApproval, true);
    assert.equal(stored.approved, false, '审计通过 ≠ 批准');
    assert.equal(stored.approver, null);
    assert.equal(stored.approvedAt, null);
    assert.equal(stored.proposalDigest, audit.digest);

    // 未批准前不可执行。
    assert.match(
      optimizerProposalExecutionBlocker(stored) ?? '',
      /需要人工审批且尚未批准/,
    );

    // 幂等：同摘要重复登记返回既有行，不新增。
    const replay = await recordOptimizerProposal(f.pool, payload, audit);
    assert.equal(replay.createdAt, stored.createdAt);
    assert.equal((await listOptimizerProposals(f.pool)).length, 1);

    // 同一 id 换载荷 = 改写审计历史，必须拒绝。
    const tampered = auditOptimizerProposal({ ...payload, changes: { effortTier: 'low' } });
    await assert.rejects(
      () => recordOptimizerProposal(f.pool, { ...payload, changes: { effortTier: 'low' } }, tampered),
      /审计历史不可覆盖/,
    );

    // 人工批准：留存 approver 与 approvedAt，此后可执行。
    const approved = await approveOptimizerProposal(f.pool, 'opt-v8-1', 'ops-zhang');
    assert.equal(approved.approved, true);
    assert.equal(approved.approver, 'ops-zhang');
    assert.match(approved.approvedAt ?? '', /^\d{4}-\d{2}-\d{2}T/);
    assert.equal(optimizerProposalExecutionBlocker(approved), null);

    // 换人覆盖审批记录必须拒绝；同一人重复批准幂等。
    await assert.rejects(
      () => approveOptimizerProposal(f.pool, 'opt-v8-1', 'ops-li'),
      /不能由他人覆盖审批记录/,
    );
    assert.equal((await approveOptimizerProposal(f.pool, 'opt-v8-1', 'ops-zhang')).approver, 'ops-zhang');

    const reread = await readOptimizerProposal(f.pool, 'opt-v8-1');
    assert.equal(reread?.approved, true);

    // 被审计拒绝的提案不能靠人工批准翻案。
    const rejectedPayload = {
      proposalId: 'opt-v8-2',
      targetTrack: 'general',
      kind: 'modify_file',
      changes: { files: ['src/rsi/policy.ts'] },
      rationale: '放宽 TCB 红线。',
      evidenceDigest: EVIDENCE,
    };
    const rejectedAudit = auditOptimizerProposal(rejectedPayload);
    assert.equal(rejectedAudit.approved, false);
    const rejected = await recordOptimizerProposal(f.pool, rejectedPayload, rejectedAudit);
    assert.equal(rejected.verdict, 'rejected');
    assert.equal(rejected.reasons.length > 0, true, '拒绝原因必须一并落库可查');
    assert.match(optimizerProposalExecutionBlocker(rejected) ?? '', /未通过审计/);
    await assert.rejects(
      () => approveOptimizerProposal(f.pool, 'opt-v8-2', 'ops-zhang'),
      /不能通过人工批准翻案/,
    );

    // 列举按登记时间倒序。
    const listed = await listOptimizerProposals(f.pool, 10);
    assert.deepEqual(listed.map(item => item.proposalId), ['opt-v8-2', 'opt-v8-1']);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 5. 路线图权威推进闭环
// ---------------------------------------------------------------------------

test('completeRoadmapPhase：phase 1 通过后 phase 2 立即可 claim，过期回执被拒', { skip }, async () => {
  const f = await fixture(2);
  const other = new pg.Pool({ connectionString: url, options: `-c search_path=${f.schema}` });
  try {
    await Promise.all([migrate(f.pool), (async () => { await migrate(other); })()]);
    const roadmap = new PgRoadmap(f.pool);
    const base = sha40('a');
    const candidate = sha40('b');

    const attempt = await roadmap.claim(1, 'phase-1', base);
    assert.equal(attempt.status, 'running');

    // 阶段 2 在阶段 1 通过前不可 claim。
    await assert.rejects(() => roadmap.claim(2, 'phase-2-early', base), RoadmapConflict);

    const completed = await completeRoadmapPhase(f.pool, {
      phaseNo: 1,
      attemptId: 'phase-1',
      candidateSha: candidate,
      threadId: 'thread-1',
      passed: true,
      checks: { unit: true, browser: true },
      reason: 'done',
    });
    assert.equal(completed.advanced, true);
    assert.equal(completed.passed, true);
    assert.equal(completed.nextPhaseNo, 2);
    assert.equal(completed.phase.status, 'passed');
    assert.equal(completed.phase.candidateSha, candidate);

    // 生产写入链打通：phase 2 立即可 claim，且基线必须等于 phase 1 的成功候选。
    const second = await roadmap.claim(2, 'phase-2', candidate);
    assert.equal(second.phaseNo, 2);
    assert.equal(second.status, 'running');

    // 幂等重放：同一份回执再次提交不推进，也不覆盖历史。
    const replay = await completeRoadmapPhase(f.pool, {
      phaseNo: 1,
      attemptId: 'phase-1',
      candidateSha: candidate,
      threadId: 'thread-1',
      passed: true,
      checks: { unit: true, browser: true },
      reason: 'done',
    });
    assert.equal(replay.advanced, false);
    assert.equal(replay.phase.status, 'passed');

    // 过期/冲突回执：不同候选或不同证据一律拒绝。
    await assert.rejects(() => completeRoadmapPhase(f.pool, {
      phaseNo: 1,
      attemptId: 'phase-1',
      candidateSha: sha40('c'),
      threadId: 'thread-1',
      passed: true,
      checks: { unit: true, browser: true },
    }), RoadmapConflict);

    // 不存在的尝试被拒。
    await assert.rejects(() => completeRoadmapPhase(f.pool, {
      phaseNo: 2,
      attemptId: 'no-such-attempt',
      candidateSha: sha40('d'),
      threadId: 'thread-2',
      passed: true,
      checks: { unit: true },
    }), RoadmapConflict);

    // 证据不完整不能标记通过。
    await assert.rejects(() => completeRoadmapPhase(f.pool, {
      phaseNo: 2,
      attemptId: 'phase-2',
      candidateSha: sha40('e'),
      threadId: 'thread-2',
      passed: true,
      checks: {},
    }), /非空的独立评测证据/);

    // 失败回执让阶段停在 failed，不给下一阶段开门。
    const thirdFailed = await completeRoadmapPhase(f.pool, {
      phaseNo: 2,
      attemptId: 'phase-2',
      candidateSha: sha40('f'),
      threadId: 'thread-2',
      passed: false,
      checks: { unit: false },
      reason: '独立评测未通过',
    });
    assert.equal(thirdFailed.advanced, true);
    assert.equal(thirdFailed.passed, false);
    assert.equal(thirdFailed.nextPhaseNo, null);
    const snapshot = await roadmap.snapshot();
    assert.equal(snapshot.phases[1]?.status, 'failed');
    // 终点阶段（8）未 claim 时不能被直接完成。
    const finalPhase = await completeRoadmapPhase(f.pool, {
      phaseNo: 8,
      attemptId: 'never', candidateSha: sha40('7'), passed: true, checks: { unit: true },
    }).catch(error => error);
    assert.ok(finalPhase instanceof RoadmapConflict, '未 claim 的终点阶段不能被直接完成');
  } finally {
    await other.end();
    await f.teardown();
  }
});

test('completeRoadmapPhase：逐阶段通过到终点后 nextPhaseNo 为 null', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const roadmap = new PgRoadmap(f.pool);
    let base = sha40('a');
    for (let phase = 1; phase <= 8; phase += 1) {
      const candidate = sha40(String(phase % 10 === 0 ? 9 : phase % 10));
      const attempt = await roadmap.claim(phase, `phase-${phase}`, base);
      assert.equal(attempt.status, 'running', `阶段 ${phase} 必须可以 claim`);
      const completed = await completeRoadmapPhase(f.pool, {
        phaseNo: phase,
        attemptId: attempt.id,
        candidateSha: candidate,
        threadId: `thread-${phase}`,
        passed: true,
        checks: { unit: true, browser: true },
      });
      assert.equal(completed.advanced, true, `阶段 ${phase} 必须被真实推进`);
      assert.equal(completed.nextPhaseNo, phase === 8 ? null : phase + 1);
      base = candidate;
    }
    const done = await roadmap.snapshot();
    assert.ok(done.phases.every(item => item.status === 'passed'));
    assert.equal(done.active, null);
  } finally {
    await f.teardown();
  }
});

test('recordPromotionTransition 只追加一条 review→approved 账本', { skip }, async () => {
  const f = await fixture();
  try {
    await migrate(f.pool);
    const stage = '01-cursor-query';
    const base = sha40('a');
    const candidate = sha40('b');
    const review = 'rsi-review:v8-promotion';
    await f.pool.query(`
      INSERT INTO rsi_reviews(id, stage, work_order, recipe, evaluator, state, base_sha, candidate_sha, attempt, checks)
      VALUES ($1,'01-cursor-query','01-cursor-query','sse-cursor-v1','rsi-eval','passed',$2,$3,1,$4)
    `, [review, base, candidate, {
      cursorQueries: true, replayed: true, missingStatus: true,
      invalidCursorStatus: true, traceCursor: true,
    }]);
    await f.pool.query(`
      INSERT INTO rsi_stages(stage, state, base_sha, trace, candidate_sha, work_order, review_id)
      VALUES ($1,'approved',$2,$3,$4,$1,$5)
    `, [stage, base, { taskId: randomUUID(), version: 1, cursor: 0, events: [] }, candidate, review]);
    await recordPromotionTransition(f.pool, stage, candidate);
    const ledger = await f.pool.query<{ from_state: string; to_state: string; review_id: string }>(`
      SELECT from_state, to_state, review_id FROM rsi_stage_transitions WHERE stage=$1
    `, [stage]);
    assert.deepEqual(ledger.rows, [{ from_state: 'review', to_state: 'approved', review_id: review }]);
  } finally {
    await f.teardown();
  }
});

// ---------------------------------------------------------------------------
// 6. 评测基线快照化
// ---------------------------------------------------------------------------

async function writeHarnessRoot(root: string, marker = 'general\n'): Promise<void> {
  const put = async (rel: string, body: string) => {
    await mkdir(join(root, ...rel.split('/').slice(0, -1)), { recursive: true });
    await writeFile(join(root, ...rel.split('/')), body, 'utf8');
  };
  await put('harness/general/GENERAL.md', marker);
  await put('harness/general/rules/one.md', 'one\n');
  await put('harness/repo-aap/AAP.md', 'repo-aap\n');
  await put('.agents/skills/demo/SKILL.md', 'skill\n');
}

test('computeHarnessSnapshotDigest：相同目录确定性一致，内容改动摘要立刻变化', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-v8-snapshot-'));
  try {
    await writeHarnessRoot(root);
    const first = await computeHarnessSnapshotDigest(root);
    const second = await computeHarnessSnapshotDigest(root);
    assert.match(first.sha256, /^[0-9a-f]{64}$/);
    assert.equal(first.sha256, second.sha256, '同一份 harness 必须给出同一摘要');
    assert.equal(first.files, 4);
    assert.deepEqual(first.trees, ['.agents/skills', 'harness/general', 'harness/repo-aap']);

    // CRLF ↔ LF 归一：行尾差异不改变基线摘要（与迁移摘要同一口径）。
    await writeFile(join(root, 'harness', 'general', 'GENERAL.md'), 'general\r\n', 'utf8');
    assert.equal((await computeHarnessSnapshotDigest(root)).sha256, first.sha256);

    // 真正的内容改动必须立刻改变摘要，且只影响摘要而非崩溃。
    await writeFile(join(root, 'harness', 'general', 'GENERAL.md'), 'general-mutated\n', 'utf8');
    const mutated = await computeHarnessSnapshotDigest(root);
    assert.notEqual(mutated.sha256, first.sha256, '基准被改动后摘要必须变化');

    // 新增文件同样改变摘要。
    await writeFile(join(root, 'harness', 'repo-aap', 'AAP.md'), 'repo-aap\n');
    await writeFile(join(root, 'harness', 'repo-aap', 'extra.md'), 'extra\n', 'utf8');
    const extended = await computeHarnessSnapshotDigest(root);
    assert.notEqual(extended.sha256, mutated.sha256);
    assert.equal(extended.files, 5);

    // 只给 general 的部署形态：缺失子树被如实跳过而不是报错。
    const onlyGeneral = await computeHarnessSnapshotDigest(root, { paths: ['harness/general'] });
    assert.deepEqual(onlyGeneral.trees, ['harness/general']);

    // 符号链接直接拒绝。
    const linked = join(root, 'harness', 'general', 'link.md');
    await writeFile(linked, 'x\n');
    await rm(linked);
    const { symlink } = await import('node:fs/promises');
    await symlink(join(root, 'harness', 'general', 'GENERAL.md'), linked).catch(() => undefined);
    const info = await import('node:fs/promises').then(fs => fs.lstat(linked).catch(() => null));
    if (info?.isSymbolicLink()) {
      await assert.rejects(() => computeHarnessSnapshotDigest(root, { paths: ['harness/general'] }), /符号链接/);
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

test('prepareTaskSandbox 可选带上 harness 基线摘要，evaluateTaskIsolated 原样回传', async () => {
  const root = await mkdtemp(join(tmpdir(), 'aap-v8-trace-'));
  try {
    await writeHarnessRoot(root);
    // 极简题库：一个快照目录 + 一个总是失败的断言脚本（只为拿判决结构）。
    const bench = join(root, 'bench');
    await mkdir(join(bench, 'snapshots', 't-1'), { recursive: true });
    await writeFile(join(bench, 'snapshots', 't-1', 'README.md'), 'task\n', 'utf8');
    await writeFile(join(bench, 'verifiers', 't-1.mjs'), 'process.exit(1);\n', 'utf8').catch(async () => {
      await mkdir(join(bench, 'verifiers'), { recursive: true });
      await writeFile(join(bench, 'verifiers', 't-1.mjs'), 'process.exit(1);\n', 'utf8');
    });
    const files = [
      { path: 'snapshots/t-1/README.md', sha256: (await import('node:crypto')).createHash('sha256').update('task\n').digest('hex') },
    ];
    const task = {
      id: 't-1', suite: 'dev' as const, domain: 'aap-internal' as const, resource: 'non-pg' as const,
      snapshotRelPath: 'snapshots/t-1', verifierRelPath: 'verifiers/t-1.mjs', prompt: 'do it',
    };
    await writeFile(join(bench, 'manifest.json'), JSON.stringify({
      version: 'v1', epochId: 'epoch-v8', createdAt: '2026-01-01T00:00:00.000Z',
      tasks: [task], files: [...files, {
        path: 'verifiers/t-1.mjs',
        sha256: (await import('node:crypto')).createHash('sha256').update('process.exit(1);\n').digest('hex'),
      }],
    }), 'utf8');

    const sandbox = await prepareTaskSandbox({
      benchRoot: bench,
      task,
      harnessRoot: root,
      scopeLayer: 'repo-aap',
      baselineSnapshotDir: root,
    });
    try {
      assert.match(sandbox.harnessSnapshotSha256 ?? '', /^[0-9a-f]{64}$/);
      assert.deepEqual(sandbox.harnessSnapshotTrees, ['.agents/skills', 'harness/general', 'harness/repo-aap']);
      const { evaluateTaskIsolated } = await import('../src/rsi/bench-sandbox.ts');
      const verdict = await evaluateTaskIsolated({
        benchRoot: bench,
        task,
        sandboxDir: sandbox.sandboxDir,
        harnessSnapshotSha256: sandbox.harnessSnapshotSha256,
      });
      assert.equal(verdict.passed, false, '断言脚本崩溃必须 fail-closed');
      assert.equal(verdict.harnessSnapshotSha256, sandbox.harnessSnapshotSha256);
    } finally {
      await sandbox.cleanup();
    }

    // 不传 baselineSnapshotDir 时默认以 harnessRoot 求摘要：生产调用方无需改动
    // 即拿到可追溯基线（P1-10 的闭环前提）。
    const plain = await prepareTaskSandbox({
      benchRoot: bench, task, harnessRoot: root, scopeLayer: 'general',
    });
    try {
      assert.match(plain.harnessSnapshotSha256 ?? '', /^[0-9a-f]{64}$/);
      assert.deepEqual(plain.harnessSnapshotTrees, ['harness/general']);
    } finally {
      await plain.cleanup();
    }

    // 显式传 false 才关闭扫描（零开销旧行为）。
    const off = await prepareTaskSandbox({
      benchRoot: bench, task, harnessRoot: root, scopeLayer: 'general', baselineSnapshotDir: false,
    });
    try {
      assert.equal(off.harnessSnapshotSha256, undefined);
      assert.deepEqual(off.mountedPaths, ['harness/general']);
    } finally {
      await off.cleanup();
    }
  } finally {
    await rm(root, { recursive: true, force: true });
  }
});

// 末尾兜底：本文件只在临时目录与隔离 schema 上工作，不触碰真实 RSI 工作根。
test('本文件不写入仓库工作区', async () => {
  const source = await readFile(new URL(import.meta.url), 'utf8');
  const workRoot = ['.local', 'rsi'].join('/');
  assert.equal(source.includes(workRoot), false, '测试不得污染真实 RSI 工作根');
});
