import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { test } from 'node:test';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import { PgRoadmap, RoadmapConflict, completeRoadmapPhase } from '../src/rsi/roadmap.ts';

const url = process.env.AAP_TEST_DATABASE_URL;
const sha = (c: string) => c.repeat(40);

test('roadmap persists phases, fences attempts and advances only on independent evidence', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_test_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const a = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const b = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const one = new PgRoadmap(a);
  const two = new PgRoadmap(b);
  try {
    await Promise.all([migrate(a), migrate(b)]);

    const empty = await one.snapshot();
    assert.equal(empty.phases.length, 8);
    assert.deepEqual(empty.phases.map(phase => phase.phaseNo), [1, 2, 3, 4, 5, 6, 7, 8]);
    assert.ok(empty.phases.every(phase => phase.status === 'pending'));
    assert.equal(empty.phases[0].previousPhaseNo, null);
    assert.equal(empty.phases[1].previousPhaseNo, 1);
    assert.equal(empty.active, null);
    assert.deepEqual(empty.attempts, []);

    const base1 = sha('a');
    await assert.rejects(two.claim(2, 'skip', base1), RoadmapConflict);

    const first = randomUUID();
    const [claimed, again] = await Promise.all([
      one.claim(1, first, base1),
      two.claim(1, first, base1),
    ]);
    assert.equal(claimed.id, again.id);
    assert.equal(claimed.status, 'running');
    await assert.rejects(two.claim(1, first, sha('b')), RoadmapConflict);
    await assert.rejects(two.claim(1, randomUUID(), base1), RoadmapConflict);

    assert.equal((await one.attachThread(1, first, 'thread-1')).threadId, 'thread-1');
    assert.equal((await two.attachThread(1, first, 'thread-1')).threadId, 'thread-1');
    await assert.rejects(two.attachThread(1, first, 'thread-2'), RoadmapConflict);
    await assert.rejects(two.bindCandidate(1, first, 'thread-2', sha('c')), RoadmapConflict);
    await assert.rejects(two.bindCandidate(1, first, 'thread-1', base1), RoadmapConflict);

    await assert.rejects(one.finish(1, first, {
      baseSha: sha('b'), candidateSha: sha('c'), threadId: 'thread-1',
      passed: true, checks: { unit: true },
    }), RoadmapConflict);
    await assert.rejects(one.finish(1, first, {
      baseSha: base1, candidateSha: sha('c'), threadId: 'thread-1',
      passed: true, checks: {},
    }), RoadmapConflict);
    await assert.rejects(one.finish(1, first, {
      baseSha: base1, candidateSha: sha('c'), threadId: 'thread-1',
      passed: true, checks: { unit: false },
    }), RoadmapConflict);
    await assert.rejects(one.finish(1, first, {
      baseSha: base1, candidateSha: sha('c'), threadId: 'thread-1',
      passed: true, checks: { unit: true },
    }), RoadmapConflict);

    const failed = await one.finish(1, first, {
      baseSha: base1, candidateSha: sha('c'), threadId: 'thread-1', passed: false,
      checks: { unit: false }, reason: 'test failure',
    });
    assert.equal(failed.status, 'failed');
    const failedView = await two.snapshot();
    assert.equal(failedView.phases[0].status, 'failed');
    assert.equal(failedView.active, null);
    assert.deepEqual(failedView.attempts.map(attempt => attempt.id), [first]);
    await assert.rejects(two.claim(2, randomUUID(), sha('c')), RoadmapConflict);
    await assert.rejects(two.finish(1, first, {
      baseSha: base1, candidateSha: sha('d'), threadId: 'thread-1',
      passed: true, checks: { unit: true },
    }), RoadmapConflict);

    const candidate = sha('c');
    const second = randomUUID();
    const race = await Promise.allSettled([
      one.claim(1, second, base1),
      two.claim(1, randomUUID(), base1),
    ]);
    assert.equal(race.filter(result => result.status === 'fulfilled').length, 1);
    const winner = race.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<PgRoadmap['claim']>>>;
    const running = winner.value.id;
    const other = running === second ? 'phase-1-other' : second;
    assert.equal((await one.snapshot()).active?.id, running);
    await assert.rejects(two.claim(1, other, base1), RoadmapConflict);
    assert.equal((await two.attachThread(1, running, 'thread-3')).threadId, 'thread-3');

    const binds = await Promise.allSettled([
      one.bindCandidate(1, running, 'thread-3', candidate),
      two.bindCandidate(1, running, 'thread-3', sha('d')),
    ]);
    assert.equal(binds.filter(result => result.status === 'fulfilled').length, 1);
    const bound = (binds.find(result => result.status === 'fulfilled') as PromiseFulfilledResult<Awaited<ReturnType<PgRoadmap['bindCandidate']>>>).value;
    assert.ok(bound.candidateSha === candidate || bound.candidateSha === sha('d'));
    const boundSha = bound.candidateSha as string;
    const replayed = await two.bindCandidate(1, running, 'thread-3', boundSha);
    assert.equal(replayed.candidateSha, boundSha);
    await assert.rejects(two.attachThread(1, running, 'thread-1'), RoadmapConflict);
    const otherCandidate = boundSha === candidate ? sha('d') : candidate;
    await assert.rejects(two.bindCandidate(1, running, 'thread-3', otherCandidate), RoadmapConflict);

    const different = boundSha === candidate ? sha('d') : candidate;
    const receipts = await Promise.allSettled([
      one.finish(1, running, {
        baseSha: base1, candidateSha: boundSha, threadId: 'thread-3',
        passed: true, checks: { unit: true, browser: true }, reason: 'done',
      }),
      two.finish(1, running, {
        baseSha: base1, candidateSha: different, threadId: 'thread-3',
        passed: true, checks: { unit: true, browser: true }, reason: 'done',
      }),
    ]);
    assert.equal(receipts.filter(result => result.status === 'fulfilled').length, 1);
    const rejectedReceipt = receipts.filter(result => result.status === 'rejected')[0];
    assert.ok(rejectedReceipt && rejectedReceipt.reason instanceof RoadmapConflict);

    const passed = await one.finish(1, running, {
      baseSha: base1, candidateSha: boundSha, threadId: 'thread-3',
      passed: true, checks: { unit: true, browser: true }, reason: 'done',
    });
    assert.equal(passed.status, 'passed');
    assert.equal(await two.finish(1, running, {
      baseSha: base1, candidateSha: boundSha, threadId: 'thread-3',
      passed: true, checks: { unit: true, browser: true }, reason: 'done',
    }).then(attempt => attempt.status), 'passed');

    const restarted = new PgRoadmap(a);
    const afterRestart = await restarted.snapshot();
    assert.equal(afterRestart.phases[0].status, 'passed');
    assert.equal(afterRestart.phases[0].candidateSha, boundSha);
    assert.equal(afterRestart.active, null);
    assert.deepEqual(afterRestart.attempts.map(attempt => attempt.id), [first, running]);
    assert.deepEqual(afterRestart.attempts.map(attempt => attempt.status), ['failed', 'passed']);

    await assert.rejects(restarted.claim(2, 'bad-base', different), RoadmapConflict);
    await assert.rejects(restarted.finish(1, first, {
      baseSha: base1, candidateSha: boundSha, threadId: 'thread-1',
      passed: true, checks: { unit: true, browser: true }, reason: 'done',
    }), RoadmapConflict);

    const runs = await Promise.allSettled([
      restarted.claim(2, `phase-2-${randomUUID()}`, boundSha),
      two.claim(2, `phase-2-${randomUUID()}`, boundSha),
    ]);
    assert.equal(runs.filter(result => result.status === 'fulfilled').length, 1);
    const failedRun = runs.filter(result => result.status === 'rejected')[0];
    assert.ok(failedRun && failedRun.reason instanceof RoadmapConflict);

    const last = (await restarted.snapshot()).active;
    assert.ok(last && last.phaseNo === 2);
    await assert.rejects(two.claim(3, 'phase-3', boundSha), RoadmapConflict);
    await assert.rejects(two.bindCandidate(2, last.id, 'thread-4', boundSha), RoadmapConflict);
    const closed = await restarted.finish(2, last.id, {
      baseSha: boundSha, candidateSha: sha('e'), passed: false, checks: { unit: true },
    });
    assert.equal(closed.status, 'failed');
    assert.equal((await new PgRoadmap(a).snapshot()).phases[1].status, 'failed');
  } finally {
    await Promise.all([a.end(), b.end()]);
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});

// ---------------------------------------------------------------------------
// M7 / v17：权威推进闭环（P1-2）
//
// `completeRoadmapPhase` 是「phase N passed → N+1 claimable」的唯一生产写入口：
// 绑定候选与完成在同一个事务内，重复回执幂等、过期回执拒绝。
// ---------------------------------------------------------------------------

test('completeRoadmapPhase 在单事务内绑定候选并推进阶段，重复回执幂等', {
  skip: !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const schema = `aap_roadmap_v8_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  const a = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  try {
    await admin.query(`CREATE SCHEMA "${schema}"`);
    await migrate(a);
    const roadmap = new PgRoadmap(a);
    const base = sha('a');
    const candidate = sha('b');

    const attempt = await roadmap.claim(1, 'p1', base);
    assert.equal(attempt.status, 'running');
    // 通过但证据为空：必须在写任何状态之前被拒。
    await assert.rejects(() => completeRoadmapPhase(a, {
      phaseNo: 1, attemptId: 'p1', candidateSha: candidate, threadId: 't1',
      passed: true, checks: {},
    }), RoadmapConflict);
    // 被拒之后阶段仍然停在 running，候选也未绑定（整笔回滚，没有半推状态）。
    const untouched = (await roadmap.snapshot()).phases[0];
    assert.equal(untouched.status, 'running');
    assert.equal(untouched.candidateSha, null);

    const done = await completeRoadmapPhase(a, {
      phaseNo: 1, attemptId: 'p1', candidateSha: candidate, threadId: 't1',
      passed: true, checks: { unit: true },
    });
    assert.deepEqual(
      { advanced: done.advanced, passed: done.passed, next: done.nextPhaseNo },
      { advanced: true, passed: true, next: 2 },
    );

    // 幂等：同回执重放不推进、不覆盖。
    const replay = await completeRoadmapPhase(a, {
      phaseNo: 1, attemptId: 'p1', candidateSha: candidate, threadId: 't1',
      passed: true, checks: { unit: true },
    });
    assert.equal(replay.advanced, false);

    // 过期回执：换候选一律拒绝。
    await assert.rejects(() => completeRoadmapPhase(a, {
      phaseNo: 1, attemptId: 'p1', candidateSha: sha('c'), threadId: 't1',
      passed: true, checks: { unit: true },
    }), RoadmapConflict);

    // 下一阶段真的可以 claim，且基线被强制等于上一阶段成功候选。
    await assert.rejects(() => roadmap.claim(2, 'p2-bad', base), RoadmapConflict);
    assert.equal((await roadmap.claim(2, 'p2', candidate)).phaseNo, 2);
  } finally {
    await a.end();
    await admin.query(`DROP SCHEMA "${schema}" CASCADE`);
    await admin.end();
  }
});
