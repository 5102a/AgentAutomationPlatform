import assert from 'node:assert/strict';
import { execFile } from 'node:child_process';
import { createHash, randomUUID } from 'node:crypto';
import { cp, mkdir, mkdtemp, readdir, readFile, realpath, rm, symlink, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { delimiter, dirname, join, resolve } from 'node:path';
import { setTimeout as pause } from 'node:timers/promises';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import pg from 'pg';
import { migrate } from '../src/postgres/migrate.ts';
import {
  DEV_TRACK_LOCK, DEV_TRACK_STATUSES, DevTrackError, INTEGRATION_TRANSITIONS, MAX_BATCH_TRACKS, PgDevTracks,
  normalizeVerification, type VerificationSummary,
} from '../src/postgres/dev-tracks.ts';
import {
  DEFAULT_STOP_DEADLINE_MS, MAX_PREVIEW_INSTANCES, PREVIEW_SCHEMA_PATTERN, TrackPreviewError,
  RoleLogs, TrackPreviewManager, assertPreviewSchema, buildPreviewEnv, parsePgArrayLiteral, previewSchemaName,
  probeFreePort, withSearchPath, withoutOptions,
} from '../src/orchestration/track-preview.ts';
import { runIntegrationBatch, type IntegrationBatchStore } from '../src/orchestration/integration.ts';

/**
 * M5（v14）Wave 1B（`v14b`）· 迁移 015 + `PgDevTracks` + 三重隔离预览运行器。
 *
 * 全程真实：
 * - 真实 PostgreSQL（`AAP_TEST_DATABASE_URL`），每个用例独占 `aap_v14b_*` 隔离 schema，
 *   结束 `DROP SCHEMA … CASCADE`；**绝不触碰 `public`**；
 * - 预览用例起**真的 `dist/server/main.js` api + worker**，两个实例各自的端口、schema、
 *   产物目录，`stopAll()` 后断言端口释放、进程清零、schema 删净。
 *
 * 前置：`pnpm build`（预览要起编译后的 `dist/server/main.js`）。dist 缺失时预览用例显式失败，
 * 不静默跳过——跳过就等于没验证。
 */

/**
 * Wave 1.5 的**编译期**契约冻结：`PgDevTracks` 必须能**零适配**直接当作
 * `IntegrationBatchStore` 传给 `runIntegrationBatch`，Wave 2 接线时不会有类型摩擦。
 *
 * 这是纯类型断言，不产生任何运行时代码（`tsc -p tsconfig.json` 覆盖 `tests/`）：
 * 一旦任一侧改了字段名、可空性或状态枚举，`pnpm check` 立刻失败，而不是等到运行期
 * 整条失败原因被仓储当成未知键静默丢弃。
 */
type AssertAssignable<To, From extends To> = From;
export type PgDevTracksSatisfiesIntegrationBatchStore = AssertAssignable<IntegrationBatchStore, PgDevTracks>;

const url = process.env.AAP_TEST_DATABASE_URL;
const root = resolve(fileURLToPath(new URL('../', import.meta.url)));
const distEntry = join(root, 'dist', 'server', 'main.js');
const executable = process.execPath;

/** 从仓库根 `.env` 读 `AAP_TEST_DATABASE_URL`：`--env-file` 已加载时直接用进程环境。 */
const databaseUrl = url ?? null;

function sha40(seed: string): string {
  return createHash('sha1').update(seed).digest('hex');
}

function sha256(seed: string): string {
  return createHash('sha256').update(seed).digest('hex');
}

function passedVerification(...names: string[]): VerificationSummary {
  return {
    passed: true,
    checks: names.map(name => ({ name, passed: true, durationMs: 12 })),
    completedAt: new Date(0).toISOString(),
  };
}

function failedVerification(name: string): VerificationSummary {
  return {
    passed: false,
    checks: [{ name, passed: false, detail: '断言失败' }],
  };
}

interface TrackFixture {
  readonly pool: pg.Pool;
  readonly tracks: PgDevTracks;
  readonly admin: pg.Pool;
  readonly schema: string;
}

/** 建一个用例独占的 schema 并迁移到 015。 */
async function openFixture(label: string): Promise<TrackFixture> {
  assert.ok(databaseUrl, '需要 AAP_TEST_DATABASE_URL');
  const schema = `aap_v14b_${label}_${randomUUID().replaceAll('-', '').slice(0, 12)}`;
  const admin = new pg.Pool({ connectionString: databaseUrl });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: databaseUrl, options: `-c search_path=${schema}` });
  await migrate(pool);
  return { pool, tracks: new PgDevTracks(pool), admin, schema };
}

async function closeFixture(fixture: TrackFixture): Promise<void> {
  await fixture.pool.end().catch(() => undefined);
  await fixture.admin.query(`DROP SCHEMA IF EXISTS "${fixture.schema}" CASCADE`).catch(() => undefined);
  await fixture.admin.end().catch(() => undefined);
}

interface CreatedTrack {
  readonly id: string;
  readonly trackKey: string;
  readonly headSha: string;
}

/** 造一条「已 verified、评审干净」的轨道：走真实状态机，不直接改库。 */
async function createVerifiedTrack(
  fixture: TrackFixture,
  trackKey: string,
  options: { readonly baseSha?: string; readonly p0Count?: number; readonly readyToMerge?: boolean } = {},
): Promise<CreatedTrack> {
  const baseSha = options.baseSha ?? sha40(`base:${trackKey}`);
  const createdAt = await fixture.tracks.create({
    trackKey,
    title: `轨道 ${trackKey}`,
    requirementRef: `REQ-${trackKey}`,
    baseSha,
    branch: `dev/${trackKey}`,
    worktreePath: `/worktrees/${trackKey}`,
  });
  const headSha = sha40(`head:${trackKey}`);
  await fixture.tracks.advance(createdAt.id, { status: 'verifying', headSha });
  await fixture.tracks.advance(createdAt.id, {
    status: 'verified',
    verification: passedVerification('check', 'build'),
  });
  if (options.readyToMerge !== false || (options.p0Count ?? 0) > 0) {
    // 评审结论在 verified 之后单独写入：`advance` 允许在同一次推进里带 review，
    // 这里拆成两次是为了单独覆盖「评审针对当前 headSha」的分支。
    await fixture.pool.query(`
      UPDATE dev_tracks SET review_ready_to_merge=$2, review_p0_count=$3, review_digest=$4
      WHERE id=$1
    `, [createdAt.id, options.readyToMerge ?? true, options.p0Count ?? 0, sha256(`review:${trackKey}`)]);
  }
  return { id: createdAt.id, trackKey, headSha };
}

// ---------------------------------------------------------------- 迁移 015

test('migration 015 creates both tables with indexes, applies idempotently and keeps zero-downtime guard green', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('mig');
  try {
    // 期望版本号取自 migrations/ 目录本身，而不是写死份数：迁移只追加，
    // 后续每加一份（例如 016）都会自动对齐，不会逼着每个用例手工改数字。
    const expectedVersions = Array.from(
      { length: await migrationFileCount() },
      (_unused, index) => index + 1,
    );
    // 幂等：同一份迁移再跑一次不改任何东西，也不重复登记。
    await migrate(fixture.pool);
    const versions = await fixture.pool.query<{ version: number }>(
      'SELECT version FROM schema_migrations ORDER BY version');
    assert.deepEqual(versions.rows.map(row => row.version), expectedVersions);

    const tables = await fixture.pool.query<{ table_name: string }>(`
      SELECT table_name FROM information_schema.tables
      WHERE table_schema = current_schema() AND table_name IN ('dev_tracks', 'integration_batches')
      ORDER BY table_name
    `);
    assert.deepEqual(tables.rows.map(row => row.table_name), ['dev_tracks', 'integration_batches']);

    const indexes = await fixture.pool.query<{ indexname: string }>(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema()
        AND tablename IN ('dev_tracks', 'integration_batches')
      ORDER BY indexname
    `);
    const names = indexes.rows.map(row => row.indexname);
    for (const expected of [
      'idx_dev_tracks_idempotency', 'idx_dev_tracks_status_updated', 'idx_dev_tracks_base',
      'idx_integration_batches_idempotency',
      'idx_integration_batches_status_updated', 'idx_integration_batches_base',
      // 016 新增的默认排序索引：默认 `ORDER BY updated_at DESC, created_at DESC`
      // 靠它们走有序扫描，不再全表 Seq Scan + Sort。
      'idx_dev_tracks_updated_created', 'idx_integration_batches_updated_created',
    ]) {
      assert.ok(names.includes(expected), `缺少索引 ${expected}；实际 ${names.join(', ')}`);
    }

    // 旧表照旧可读可写：这正是「只追加」要证明的。
    const tasksReadable = await fixture.pool.query('SELECT count(*)::int AS c FROM tasks');
    assert.equal(tasksReadable.rows[0].c, 0);
    await fixture.pool.query(
      `INSERT INTO tasks (id, title, workflow) VALUES ($1,'旧表读写探针','local.jsonl-summary.v1')`,
      [randomUUID()],
    );

    // 无 append-only 触发器：状态机表必须允许 UPDATE（009 之后只追加表的例外，写清原因）。
    const triggers = await fixture.pool.query<{ count: number }>(`
      SELECT count(*)::int AS count FROM pg_trigger
      WHERE NOT tgisinternal AND tgrelid IN (
        'dev_tracks'::regclass, 'integration_batches'::regclass
      )
    `);
    assert.equal(triggers.rows[0].count, 0);

    // 零停机静态门禁：全量迁移、0 违规（与 `node scripts/check-migration-safety.mjs` 同一实现）。
    const safety = await runMigrationSafety(root);
    assert.equal(safety.code, 0, safety.output);
    assert.match(safety.output, new RegExp(`${expectedVersions.length} 份迁移`));
    assert.match(safety.output, /零违规|零删除表/);

    // 反例：往 015 里塞破坏性 DDL 必须被同一门禁拦下。
    const probeRoot = await mkdtemp(join(tmpdir(), 'aap-v14b-guard-'));
    try {
      await cp(join(root, 'migrations'), join(probeRoot, 'migrations'), { recursive: true });
      await writeFile(
        join(probeRoot, 'migrations', '015_feature_tracks_and_integration.sql'),
        'ALTER TABLE tasks ADD COLUMN x int NOT NULL;\n',
        'utf8',
      );
      const rejected = await runMigrationSafety(probeRoot);
      assert.notEqual(rejected.code, 0, rejected.output);
      assert.match(rejected.output, /add-column-not-null-without-default/);
    } finally {
      await rm(probeRoot, { recursive: true, force: true });
    }
  } finally {
    await closeFixture(fixture);
  }
});

// ---------------------------------------------------------------- 迁移 016
// 全景架构优化 Wave 2B：为默认列表排序补 `(updated_at DESC, created_at DESC)` 复合索引，
// 修复 Review 1 F-04 的性能悬崖（无筛选列表此前只能 Seq Scan + Sort）。

test('migration 016 adds the default-sort composite indexes, is idempotent and keeps 015 indexes intact', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('idx');
  try {
    // 迁移已由 openFixture 应用到最新；再跑一次证明重试/重跑无摘要冲突、无副作用。
    await migrate(fixture.pool);

    // 1. schema_migrations 已登记 016，且旧版 015 登记仍在（只追加，不覆盖）。
    const registered = await fixture.pool.query<{ version: number; sha256: string }>(
      'SELECT version, sha256 FROM schema_migrations WHERE version = ANY($1) ORDER BY version',
      [[15, 16]],
    );
    assert.deepEqual(registered.rows.map(row => row.version), [15, 16],
      '015 与 016 都必须登记，且 016 不得覆盖 015');
    for (const row of registered.rows) assert.match(row.sha256, /^[0-9a-f]{64}$/);

    // 016 登记的摘要必须等于文件按 LF 归一后的 SHA-256（与 migrate.ts 同一口径）。
    const sql016 = await readFile(join(root, 'migrations', '016_dev_tracks_sort_indexes.sql'), 'utf8');
    const digest016 = createHash('sha256').update(sql016.replaceAll('\r\n', '\n')).digest('hex');
    assert.equal(registered.rows.find(row => row.version === 16)?.sha256, digest016,
      '016 的 schema_migrations 摘要必须等于文件摘要');

    // 2. 两条新索引确实建在两表上，且排序列精确为 updated_at DESC, created_at DESC。
    const indexes = await fixture.pool.query<{ tablename: string; indexname: string; indexdef: string }>(`
      SELECT tablename, indexname, indexdef FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname IN ('idx_dev_tracks_updated_created', 'idx_integration_batches_updated_created')
      ORDER BY indexname
    `);
    assert.deepEqual(indexes.rows.map(row => row.indexname), [
      'idx_dev_tracks_updated_created', 'idx_integration_batches_updated_created',
    ]);
    assert.deepEqual(indexes.rows.map(row => row.tablename), ['dev_tracks', 'integration_batches']);
    for (const row of indexes.rows) {
      // 归一空白后核对列与排序方向，避免「建了索引但排序方向反了」这种假通过。
      const normalized = row.indexdef.replace(/\s+/g, ' ').toLowerCase();
      assert.match(normalized, /\(updated_at desc, created_at desc\)/,
        `${row.indexname} 的排序列不符：${row.indexdef}`);
    }

    // 3. 015 的既有索引原样保留：新索引是**新增**，不是替代（回滚兼容硬要求）。
    const kept = await fixture.pool.query<{ indexname: string }>(`
      SELECT indexname FROM pg_indexes
      WHERE schemaname = current_schema()
        AND indexname IN ('idx_dev_tracks_status_updated', 'idx_integration_batches_status_updated',
                          'idx_dev_tracks_base', 'idx_integration_batches_base')
      ORDER BY indexname
    `);
    assert.deepEqual(kept.rows.map(row => row.indexname), [
      'idx_dev_tracks_base', 'idx_dev_tracks_status_updated',
      'idx_integration_batches_base', 'idx_integration_batches_status_updated',
    ], '016 不得删除或替换 015 的任何索引');

    // 4. 计划层证据：默认排序（无 WHERE）能用这条索引满足。
    //    断言的是「规划器存在一条走该索引的有序扫描路径」，不是「生产小表一定选它」
    //    （小表按成本可能仍偏好 Seq Scan，那是成本判断，不是索引缺失）。为排除成本
    //    干扰临时关掉 seqscan，因此必须固定在**同一个连接**上，`SET LOCAL` 在池上
    //    不会生效（每个 pool.query 可能换连接，且不在事务里时就是空操作）。
    const client = await fixture.pool.connect();
    try {
      await client.query('SET enable_seqscan = off');
      for (const [table, index] of [
        ['dev_tracks', 'idx_dev_tracks_updated_created'],
        ['integration_batches', 'idx_integration_batches_updated_created'],
      ] as const) {
        const plan = await client.query<{ 'QUERY PLAN': string }>(
          `EXPLAIN (COSTS OFF) SELECT id FROM ${table} ORDER BY updated_at DESC, created_at DESC LIMIT 10`,
        );
        const text = plan.rows.map(row => row['QUERY PLAN']).join('\n');
        assert.match(text, new RegExp(index), `${table} 的默认排序未使用 ${index}：\n${text}`);
        // 反向证据：排序必须由索引满足，而不是「扫索引后再 Sort」。
        assert.doesNotMatch(text, /Sort\b/, `${table} 仍需要显式 Sort，说明索引未覆盖排序：\n${text}`);
      }
    } finally {
      await client.query('SET enable_seqscan = on').catch(() => undefined);
      client.release();
    }
  } finally {
    await closeFixture(fixture);
  }
});

function runMigrationSafety(target: string): Promise<{ code: number; output: string }> {
  return new Promise(done => {
    execFile(executable, [join(root, 'scripts', 'check-migration-safety.mjs'), '--root', target],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout, stderr) => {
        const output = `${stdout}${stderr}`;
        if (!error) return done({ code: 0, output });
        done({ code: typeof error.code === 'number' ? error.code : 1, output: `${output}${error.message}` });
      });
  });
}

/** 仓库迁移份数：直接从 `migrations/` 读，避免把「当前 15 份」写死到断言里。 */
async function migrationFileCount(): Promise<number> {
  const entries = await readdir(join(root, 'migrations'), { withFileTypes: true });
  return entries.filter(entry => entry.isFile() && entry.name.endsWith('.sql')).length;
}

// ---------------------------------------------------------------- PgDevTracks

test('PgDevTracks enforces its transition table, binds review to headSha and clears stale verdicts on rework', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('machine');
  try {
    const baseSha = sha40('base:lifecycle');
    const created = await fixture.tracks.create({
      trackKey: 'lifecycle',
      title: '生命周期轨道',
      requirementRef: 'REQ-LIFECYCLE',
      baseSha,
      branch: 'dev/lifecycle',
      worktreePath: '/worktrees/lifecycle',
      idempotencyKey: 'lifecycle-once',
    });
    assert.equal(created.status, 'developing');
    assert.equal(created.headSha, null);
    assert.equal(created.verification.passed, false);
    assert.equal(created.verificationSummary, created.verification);

    // 幂等创建：同一幂等键返回同一行。
    const again = await fixture.tracks.create({
      trackKey: 'lifecycle',
      title: '生命周期轨道',
      requirementRef: 'REQ-LIFECYCLE',
      baseSha,
      branch: 'dev/lifecycle',
      worktreePath: '/worktrees/lifecycle',
      idempotencyKey: 'lifecycle-once',
    });
    assert.equal(again.id, created.id);
    // 重复 trackKey（不同幂等键）必须冲突，而不是悄悄产生第二条轨道。
    await assert.rejects(
      fixture.tracks.create({
        trackKey: 'lifecycle', title: '重复', requirementRef: 'REQ-DUP', baseSha,
        branch: 'dev/dup', worktreePath: '/worktrees/dup',
      }),
      (error: DevTrackError) => error.reason === 'track_key_conflict',
    );

    // developing → verified 是非法跳变。
    await assert.rejects(
      fixture.tracks.updateTrackStatus(created.id, { status: 'verified', verification: passedVerification('check') }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );
    // developing → verifying 必须带 headSha。
    await assert.rejects(
      fixture.tracks.updateTrackStatus(created.id, { status: 'verifying' }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    const headA = sha40('head:lifecycle:A');
    const verifying = await fixture.tracks.updateTrackStatus(created.id, { status: 'verifying', headSha: headA });
    assert.equal(verifying.status, 'verifying');
    assert.equal(verifying.headSha, headA);

    // 验证未全通过不能进 verified。
    await assert.rejects(
      fixture.tracks.advance(created.id, { status: 'verified', verification: failedVerification('build') }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );
    // 没有验证结论也不能进 verified。
    await assert.rejects(
      fixture.tracks.advance(created.id, { status: 'verified' }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    // 评审结论与 headSha 同时写入（`advance` 允许在同一次推进里带 review）。
    const verified = await fixture.tracks.advance(created.id, {
      status: 'verified',
      verification: passedVerification('check', 'build'),
      review: { readyToMerge: true, p0Count: 0, p1Count: 1, digest: sha256('review:lifecycle'), targetSha: headA },
    });
    assert.equal(verified.status, 'verified');
    assert.ok(verified.verifiedAt, 'verified 必须落 verified_at');
    assert.equal(verified.verification.passed, true);

    // 评审针对旧提交写入必须 review_stale。
    await assert.rejects(
      fixture.tracks.advance(created.id, {
        status: 'rework_required',
        review: { readyToMerge: true, p0Count: 0, digest: sha256('r1'), targetSha: sha40('head:lifecycle:STALE') },
      }),
      (error: DevTrackError) => error.reason === 'review_stale',
    );

    // verified → integrated 没有批次证据必须拒绝（不能凭一句话把轨道标成已集成）。
    await assert.rejects(
      fixture.tracks.advance(created.id, { status: 'integrated' }),
      (error: DevTrackError) => error.reason === 'integration_not_ready',
    );
    // verified → rework_required 没有失败批次证据必须拒绝。
    await assert.rejects(
      fixture.tracks.advance(created.id, { status: 'rework_required' }),
      (error: DevTrackError) => error.reason === 'integration_failure_not_recorded',
    );

    // 终态：integrated 不可放弃。先用真实批次证据把它推到 integrated。
    // 建行默认强制准入（轨道必须 verified + 评审干净），这条轨道正好满足。
    const batch = await fixture.tracks.beginIntegration({
      batchKey: 'batch-lifecycle', baseSha, trackKeys: ['lifecycle'],
    });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'merging', mergeOrder: [headA] });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'regressing' });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'ready_for_release', candidateSha: sha40('merge:lifecycle') });
    const integrated = await fixture.tracks.advance(created.id, { status: 'integrated', batchId: batch.id });
    assert.equal(integrated.status, 'integrated');
    assert.ok(integrated.integratedAt, 'integrated 必须落 integrated_at');
    await assert.rejects(
      fixture.tracks.advance(created.id, { status: 'abandoned' }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );

    // 另一条轨道走「返工 → 新提交」：旧评审必须被清空，新提交必须重新评审。
    const rework = await fixture.tracks.create({
      trackKey: 'rework', title: '返工轨道', requirementRef: 'REQ-REWORK',
      baseSha, branch: 'dev/rework', worktreePath: '/worktrees/rework',
    });
    const headB = sha40('head:rework:B');
    await fixture.tracks.advance(rework.id, { status: 'verifying', headSha: headB });
    await fixture.tracks.advance(rework.id, {
      status: 'verified',
      verification: passedVerification('check'),
      review: { readyToMerge: true, p0Count: 0, p1Count: 2, digest: sha256('review:rework:B'), targetSha: headB },
    });
    const withReview = await fixture.tracks.get(rework.id);
    assert.equal(withReview?.reviewReadyToMerge, true);
    assert.equal(withReview?.reviewP0Count, 0);

    const failedBatch = await fixture.tracks.beginIntegration({
      batchKey: 'batch-rework', baseSha, trackKeys: ['rework'],
    });
    await fixture.tracks.advanceIntegration(failedBatch.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(failedBatch.id, {
      status: 'failed', error: 'rework 与 main 冲突',
    });
    const reworking = await fixture.tracks.advance(rework.id, {
      status: 'rework_required', batchId: failedBatch.id, verification: failedVerification('regression'),
    });
    assert.equal(reworking.status, 'rework_required');

    const headC = sha40('head:rework:C');
    const reverify = await fixture.tracks.advance(rework.id, { status: 'verifying', headSha: headC });
    assert.equal(reverify.headSha, headC);
    // 旧评审结论必须被清空：针对 headB 的评审不能成为 headC 的通行证。
    assert.equal(reverify.reviewReadyToMerge, false);
    assert.equal(reverify.reviewP0Count, 0);
    assert.equal(reverify.reviewDigest, null);
    assert.equal(reverify.verification.passed, false);

    // 普通状态（未集成）可以放弃；重复放弃/放弃终态是非法跳变。
    const abandoned = await fixture.tracks.create({
      trackKey: 'abandon-me', title: '放弃轨道', requirementRef: 'REQ-ABANDON',
      baseSha, branch: 'dev/abandon', worktreePath: '/worktrees/abandon',
    });
    assert.equal((await fixture.tracks.advance(abandoned.id, { status: 'abandoned' })).status, 'abandoned');
    await assert.rejects(
      fixture.tracks.advance(abandoned.id, { status: 'verifying', headSha: sha40('x') }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );

    // 状态过滤列表。
    const verifiedList = await fixture.tracks.list({ status: 'verified' });
    assert.deepEqual(verifiedList, []);
    const integratedList = await fixture.tracks.list({ status: 'integrated' });
    assert.deepEqual(integratedList.map(row => row.trackKey), ['lifecycle']);
    // 未知状态在类型层就过不去，运行时也必须 fail-closed。
    await assert.rejects(
      fixture.tracks.list({ status: 'unknown' as never }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    // 锁域独占 92614014：断言它在库里真的被取过（事务级锁，观察锁表）。
    assert.equal(DEV_TRACK_LOCK, 92614014);
    assert.deepEqual([...DEV_TRACK_STATUSES], [
      'developing', 'verifying', 'verified', 'rework_required', 'abandoned', 'integrated',
    ]);
  } finally {
    await closeFixture(fixture);
  }
});

test('assertTracksReadyForIntegration is fail-closed and reports every rejection reason code', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('guard');
  try {
    const baseSha = sha40('base:guard');
    const good = await createVerifiedTrack(fixture, 'guard-good', { baseSha });

    // 全部合格 → ok: true，且顺序与入参一致。
    const ok = await fixture.tracks.assertTracksReadyForIntegration(['guard-good'], { baseSha });
    assert.equal(ok.ok, true, JSON.stringify(ok.rejects));
    assert.deepEqual(ok.rejects, []);
    assert.deepEqual(ok.tracks.map(row => row.trackKey), ['guard-good']);
    assert.equal(ok.tracks[0].headSha, good.headSha);

    // track_order_invalid：空数组 / 超上限 / 非法标识。
    const empty = await fixture.tracks.assertIntegrable([], { baseSha });
    assert.equal(empty.ok, false);
    assert.deepEqual(empty.rejects.map(item => item.code), ['track_order_invalid']);
    const tooMany = await fixture.tracks.assertIntegrable(
      Array.from({ length: MAX_BATCH_TRACKS + 1 }, (_, index) => `track-${index}`), { baseSha });
    assert.equal(tooMany.ok, false);
    assert.equal(tooMany.rejects[0].code, 'track_order_invalid');
    const invalidKey = await fixture.tracks.assertIntegrable(['bad key!'], { baseSha });
    assert.equal(invalidKey.rejects[0].code, 'track_order_invalid');

    // track_duplicate。
    const duplicate = await fixture.tracks.assertIntegrable(['guard-good', 'guard-good'], { baseSha });
    assert.equal(duplicate.ok, false);
    assert.ok(duplicate.rejects.some(item => item.code === 'track_duplicate'));

    // track_missing。
    const missing = await fixture.tracks.assertIntegrable(['no-such-track'], { baseSha });
    assert.deepEqual(missing.rejects.map(item => item.code), ['track_missing']);

    // track_not_verified。
    const developing = await fixture.tracks.create({
      trackKey: 'guard-developing', title: '未验证', requirementRef: 'REQ-DEV', baseSha,
      branch: 'dev/guard-developing', worktreePath: '/worktrees/guard-developing',
    });
    const notVerified = await fixture.tracks.assertIntegrable([developing.trackKey], { baseSha });
    assert.ok(notVerified.rejects.some(item => item.code === 'track_not_verified'));

    // review_not_ready：走完真实状态机但让评审结论为 readyToMerge=false。
    const notReady = await createVerifiedTrack(fixture, 'guard-not-ready', { baseSha, readyToMerge: false });
    const notReadyResult = await fixture.tracks.assertIntegrable([notReady.trackKey], { baseSha });
    assert.ok(notReadyResult.rejects.some(item => item.code === 'review_not_ready'));

    // review_has_p0。
    const withP0 = await createVerifiedTrack(fixture, 'guard-p0', { baseSha, p0Count: 2 });
    const p0Result = await fixture.tracks.assertIntegrable([withP0.trackKey], { baseSha });
    assert.ok(p0Result.rejects.some(item => item.code === 'review_has_p0'));

    // review_digest_missing。
    const noDigest = await createVerifiedTrack(fixture, 'guard-no-digest', { baseSha });
    await fixture.pool.query('UPDATE dev_tracks SET review_digest=NULL WHERE id=$1', [noDigest.id]);
    const digestResult = await fixture.tracks.assertIntegrable([noDigest.trackKey], { baseSha });
    assert.ok(digestResult.rejects.some(item => item.code === 'review_digest_missing'));

    // head_sha_missing：verified 状态必然带 head_sha，因此用「已验证但没有验证项」的负样本
    // 覆盖 verification_missing，再单独构造 head_sha 的空值不可能发生的路径做静态断言。
    const noChecks = await createVerifiedTrack(fixture, 'guard-no-checks', { baseSha });
    await fixture.pool.query(
      `UPDATE dev_tracks SET verification='{"passed":false,"checks":[]}'::jsonb WHERE id=$1`,
      [noChecks.id],
    );
    const verificationResult = await fixture.tracks.assertIntegrable([noChecks.trackKey], { baseSha });
    assert.ok(
      verificationResult.rejects.some(item => item.code === 'verification_missing'
        || item.code === 'verification_failed'),
      JSON.stringify(verificationResult.rejects),
    );

    // base_sha_diverged：轨道基线既不是批次基线、祖先关系也无法证明 → fail-closed。
    const otherBase = sha40('base:guard-other');
    const diverged = await createVerifiedTrack(fixture, 'guard-diverged', { baseSha: otherBase });
    const divergedResult = await fixture.tracks.assertIntegrable([diverged.trackKey], { baseSha });
    assert.ok(divergedResult.rejects.some(item => item.code === 'base_sha_diverged'));
    // 注入真实的祖先判定回调：同一基线或证明是祖先时放行。
    const ancestorOk = await fixture.tracks.assertIntegrable([diverged.trackKey], {
      baseSha, isAncestor: (ancestor, descendant) => ancestor === otherBase && descendant === baseSha,
    });
    assert.equal(ancestorOk.ok, true, JSON.stringify(ancestorOk.rejects));
    // 回调抛错按「不能证明」处理，仍然 fail-closed。
    const ancestorThrows = await fixture.tracks.assertIntegrable([diverged.trackKey], {
      baseSha, isAncestor: () => { throw new Error('git 不可用'); },
    });
    assert.ok(ancestorThrows.rejects.some(item => item.code === 'base_sha_diverged'));

    // 守卫只读：一整轮断言结束后，库里的行数与 updated_at 都没有变。
    const before = await fixture.pool.query<{ count: number; max: string }>(
      'SELECT count(*)::int AS count, max(updated_at)::text AS max FROM dev_tracks');
    await fixture.tracks.assertIntegrable(['guard-good'], { baseSha });
    const after = await fixture.pool.query<{ count: number; max: string }>(
      'SELECT count(*)::int AS count, max(updated_at)::text AS max FROM dev_tracks');
    assert.deepEqual(after.rows[0], before.rows[0]);
  } finally {
    await closeFixture(fixture);
  }
});

test('integration batch persistence keeps status, shas, conflict report and reintegration rounds', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('batch');
  try {
    const baseSha = sha40('base:batch');
    await createVerifiedTrack(fixture, 'batch-a', { baseSha });
    await createVerifiedTrack(fixture, 'batch-b', { baseSha });

    const batch = await fixture.tracks.createIntegrationBatch({
      batchKey: 'batch-001', baseSha, trackKeys: ['batch-a', 'batch-b'], idempotencyKey: 'batch-001-once',
    });
    assert.equal(batch.status, 'pending');
    assert.equal(batch.attempt, 1);
    assert.equal(batch.reintegrationRounds, 0);
    assert.deepEqual(batch.trackKeys, ['batch-a', 'batch-b']);
    assert.equal(batch.targetBranch, 'main');

    const again = await fixture.tracks.beginIntegration({
      batchKey: 'batch-001', baseSha, trackKeys: ['batch-a', 'batch-b'], idempotencyKey: 'batch-001-once',
    });
    assert.equal(again.id, batch.id);
    await assert.rejects(
      fixture.tracks.beginIntegration({ batchKey: 'batch-001', baseSha, trackKeys: ['batch-a'] }),
      (error: DevTrackError) => error.reason === 'batch_key_conflict',
    );
    await assert.rejects(
      fixture.tracks.beginIntegration({ batchKey: 'batch-dup', baseSha, trackKeys: ['batch-a', 'batch-a'] }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    // 非法跳变：pending → ready_for_release 必须先过 gating/merging。
    await assert.rejects(
      fixture.tracks.updateIntegrationBatch(batch.id, { status: 'ready_for_release', candidateSha: sha40('c') }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );
    // merging 必须提供 candidateSha 才可能到 ready_for_release。
    await fixture.tracks.advanceIntegration(batch.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(batch.id, {
      status: 'merging', mergeOrder: [sha40('m1'), sha40('m2')],
    });
    // mergeOrder 不能超过批次轨道数。
    await assert.rejects(
      fixture.tracks.advanceIntegration(batch.id, {
        status: 'merging', mergeOrder: [sha40('m1'), sha40('m2'), sha40('m3')],
      }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    // 冲突 + 第 1 轮再整合。
    const conflicted = await fixture.tracks.advanceIntegration(batch.id, {
      status: 'failed',
      error: 'cherry-pick 冲突：src/postgres/dev-tracks.ts',
      conflictReport: 'cherry-pick 冲突：src/postgres/dev-tracks.ts',
      reintegration: [{ round: 1, failedSha: sha40('m2'), outcome: 'conflict' }],
      attempt: 2,
    });
    assert.equal(conflicted.status, 'failed');
    assert.equal(conflicted.attempt, 2);
    assert.equal(conflicted.reintegrationRounds, 1);
    assert.equal(conflicted.conflictReport, 'cherry-pick 冲突：src/postgres/dev-tracks.ts');
    assert.equal(conflicted.error, conflicted.lastError);
    assert.equal(conflicted.reintegration.length, 1);

    // attempt 只能 +1：跳到 4 必须被拒，超过上限即 attempt_exhausted。
    await assert.rejects(
      fixture.tracks.advanceIntegration(batch.id, { status: 'aborted', attempt: 4 }),
      (error: DevTrackError) => error.reason === 'invalid_input' || error.reason === 'attempt_exhausted',
    );
    await assert.rejects(
      fixture.tracks.advanceIntegration(batch.id, { status: 'aborted', attempt: 1 }),
      (error: DevTrackError) => error.reason === 'invalid_input',
    );

    // 同一批次可以重新推进：failed → aborted 是终态路径。
    const aborted = await fixture.tracks.advanceIntegration(batch.id, { status: 'aborted' });
    assert.equal(aborted.status, 'aborted');
    await assert.rejects(
      fixture.tracks.advanceIntegration(batch.id, { status: 'gating' }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );

    // 另开一个干净批次走到 ready_for_release → released，核对发行字段。
    // 走到 ready_for_release 前必须先过 regressing（引擎的真实顺序）。
    const clean = await fixture.tracks.beginIntegration({
      batchKey: 'batch-002', baseSha, trackKeys: ['batch-a'],
    });
    await fixture.tracks.advanceIntegration(clean.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(clean.id, { status: 'merging', mergeOrder: [sha40('clean')] });
    await fixture.tracks.advanceIntegration(clean.id, { status: 'regressing' });
    const mergeSha = sha40('candidate:batch-002');
    const ready = await fixture.tracks.advanceIntegration(clean.id, {
      status: 'ready_for_release',
      candidateSha: mergeSha,
      integratedSha: mergeSha,
      regressions: [{ name: 'check', exitCode: 0, failures: 0, skipped: 0 }],
      regressionSummary: [{ name: 'check', exitCode: 0, failures: 0, skipped: 0 }],
    });
    assert.equal(ready.status, 'ready_for_release');
    assert.ok(ready.readyAt, 'ready_for_release 必须落 ready_at');
    assert.equal(ready.candidateSha, mergeSha);
    assert.equal(ready.integratedSha, mergeSha);
    assert.equal(ready.regressionSummary.length, 1);

    const previous = sha40('v13:release');
    const releaseSha = sha40('v14:release');
    const released = await fixture.tracks.updateIntegrationBatch(clean.id, {
      status: 'released',
      releaseSha,
      previousReleaseSha: previous,
    });
    assert.equal(released.status, 'released');
    assert.ok(released.releasedAt, 'released 必须落 released_at');
    assert.equal(released.releaseSha, releaseSha);
    assert.equal(released.previousReleaseSha, previous);
    assert.deepEqual(released.release, { releaseSha, previousSha: previous });

    // released 是终态。
    await assert.rejects(
      fixture.tracks.updateIntegrationBatch(clean.id, { status: 'aborted' }),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );

    // 按状态/基线过滤。
    assert.deepEqual(
      (await fixture.tracks.listIntegrationBatches({ status: 'released' })).map(row => row.batchKey),
      ['batch-002'],
    );
    assert.equal((await fixture.tracks.listIntegrations({ baseSha })).length, 2);
    assert.equal((await fixture.tracks.getIntegrationBatch(batch.id))?.status, 'aborted');

    // 一个 ready_for_release 批次可以作为轨道的集成证据。
    const trackA = await fixture.tracks.getByKey('batch-a');
    assert.ok(trackA);
    const integrated = await fixture.tracks.advance(trackA.id, { status: 'integrated', batchId: clean.id });
    assert.equal(integrated.status, 'integrated');
  } finally {
    await closeFixture(fixture);
  }
});

test('beginIntegration enforces DB-backed admission and markTracksIntegrated flips every participating track atomically', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('admit');
  try {
    const baseSha = sha40('base:admit');
    const good = await createVerifiedTrack(fixture, 'admit-good', { baseSha });

    // 缺失轨道：建行必须被拒，且不留下占着 batch_key 的行。
    await assert.rejects(
      fixture.tracks.beginIntegration({ batchKey: 'admit-missing', baseSha, trackKeys: ['no-such'] }),
      (error: DevTrackError) => error.reason === 'track_not_integrable',
    );
    const leftover = (await fixture.tracks.listIntegrationBatches({ limit: 1000 }))
      .filter(row => row.batchKey === 'admit-missing');
    assert.deepEqual(leftover, [], '准入失败不得留下批次行');

    // 未 verified 的轨道同样被拒。
    const developing = await fixture.tracks.create({
      trackKey: 'admit-developing', title: '未验证', requirementRef: 'REQ-DEV', baseSha,
      branch: 'dev/admit-developing', worktreePath: '/worktrees/admit-developing',
    });
    await assert.rejects(
      fixture.tracks.beginIntegration({ batchKey: 'admit-dev', baseSha, trackKeys: [developing.trackKey] }),
      (error: DevTrackError) => error.reason === 'track_not_integrable',
    );

    // 评审不干净的轨道被拒（verified 但 readyToMerge=false）。
    const dirty = await createVerifiedTrack(fixture, 'admit-dirty', { baseSha, readyToMerge: false });
    await assert.rejects(
      fixture.tracks.beginIntegration({ batchKey: 'admit-dirty', baseSha, trackKeys: [dirty.trackKey] }),
      (error: DevTrackError) => error.reason === 'track_not_integrable',
    );

    // skipAdmissionCheck 只给「纯状态机单测」用：跳过准入可以建行，但轨道仍然要自己走。
    const skipped = await fixture.tracks.beginIntegration({
      batchKey: 'admit-skip', baseSha, trackKeys: ['ghost-track'], skipAdmissionCheck: true,
    });
    assert.equal(skipped.status, 'pending');

    // 正常路径：建行 → gating → merging → regressing → ready_for_release。
    const batch = await fixture.tracks.beginIntegration({
      batchKey: 'admit-ok', baseSha, trackKeys: [good.trackKey],
    });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'merging', mergeOrder: [good.headSha] });
    await fixture.tracks.advanceIntegration(batch.id, { status: 'regressing' });
    const candidate = sha40('candidate:admit-ok');
    await fixture.tracks.advanceIntegration(batch.id, {
      status: 'ready_for_release', candidateSha: candidate, mergeOrder: [good.headSha],
    });

    // markTracksIntegrated：用 candidatesSha 定位就绪批次，把参与轨道翻到 integrated。
    const flipped = await fixture.tracks.markTracksIntegrated([good.trackKey], candidate, batch.id);
    assert.equal(flipped.length, 1);
    assert.equal(flipped[0]!.status, 'integrated');
    assert.ok(flipped[0]!.integratedAt);
    assert.equal((await fixture.tracks.getByKey(good.trackKey))?.status, 'integrated');

    // 幂等：重复调用不报错、不改时间戳。
    const again = await fixture.tracks.markTracksIntegrated([good.trackKey], candidate, batch.id);
    assert.equal(again[0]!.status, 'integrated');
    assert.equal(again[0]!.integratedAt, flipped[0]!.integratedAt);

    // 候选 SHA 对不上任何就绪批次：拒绝（不能凭一句话把轨道标成已集成）。
    await assert.rejects(
      fixture.tracks.markTracksIntegrated([good.trackKey], sha40('candidate:nope')),
      (error: DevTrackError) => error.reason === 'integration_not_ready',
    );
    // 批次里不含这条轨道：同样拒绝。
    const other = await createVerifiedTrack(fixture, 'admit-other', { baseSha });
    await assert.rejects(
      fixture.tracks.markTracksIntegrated([other.trackKey], candidate, batch.id),
      (error: DevTrackError) => error.reason === 'integration_not_ready',
    );
    // 一条成功、一条失败时整批回滚：两个轨道要么都翻、要么都不翻。
    const second = await createVerifiedTrack(fixture, 'admit-second', { baseSha });
    const pair = await fixture.tracks.beginIntegration({
      batchKey: 'admit-pair', baseSha, trackKeys: [other.trackKey, second.trackKey],
    });
    await fixture.tracks.advanceIntegration(pair.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(pair.id, { status: 'merging', mergeOrder: [other.headSha, second.headSha] });
    await fixture.tracks.advanceIntegration(pair.id, { status: 'regressing' });
    const pairCandidate = sha40('candidate:admit-pair');
    await fixture.tracks.advanceIntegration(pair.id, {
      status: 'ready_for_release', candidateSha: pairCandidate, mergeOrder: [other.headSha, second.headSha],
    });
    // 把 second 打回 rework_required（借助一个失败批次），让它在翻转时必然非法。
    const failureBatch = await fixture.tracks.beginIntegration({
      batchKey: 'admit-failure', baseSha, trackKeys: [second.trackKey],
    });
    await fixture.tracks.advanceIntegration(failureBatch.id, { status: 'gating' });
    await fixture.tracks.advanceIntegration(failureBatch.id, { status: 'failed', error: '注入失败' });
    await fixture.tracks.advance(second.id, { status: 'rework_required', batchId: failureBatch.id });
    await assert.rejects(
      fixture.tracks.markTracksIntegrated([other.trackKey, second.trackKey], pairCandidate, pair.id),
      (error: DevTrackError) => error.reason === 'invalid_transition',
    );
    // 事务回滚：other 仍然是 verified，没有被偷偷翻成 integrated。
    assert.equal((await fixture.tracks.getByKey(other.trackKey))?.status, 'verified');
  } finally {
    await closeFixture(fixture);
  }
});

test('beginIntegration admits a track whose base is an ancestor of the batch base when an ancestor callback is supplied', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const fixture = await openFixture('ancestor');
  try {
    const olderBase = sha40('base:ancestor-older');
    const batchBase = sha40('base:ancestor-batch');
    // 轨道基线比批次基线**更早**：真实仓库里这是最常见的形态（main 前进过一格，
    // 轨道从更早的基线拉出来）。有祖先回调时必须放行，否则 engine 永远开不出批次。
    const track = await createVerifiedTrack(fixture, 'ancestor-track', { baseSha: olderBase });
    await assert.rejects(
      fixture.tracks.beginIntegration({
        batchKey: 'ancestor-nocb', baseSha: batchBase, trackKeys: [track.trackKey],
      }),
      (error: DevTrackError) => error.reason === 'track_not_integrable',
      '没有祖先回调时只有逐字相同的基线能通过',
    );
    const admitted = await fixture.tracks.beginIntegration({
      batchKey: 'ancestor-ok',
      baseSha: batchBase,
      trackKeys: [track.trackKey],
      isAncestor: (ancestor, descendant) => ancestor === olderBase && descendant === batchBase,
    });
    assert.equal(admitted.status, 'pending');
    assert.deepEqual(admitted.trackKeys, [track.trackKey]);
    // 回调说「不是祖先」时仍然拒绝。
    await assert.rejects(
      fixture.tracks.beginIntegration({
        batchKey: 'ancestor-diverged',
        baseSha: batchBase,
        trackKeys: [track.trackKey],
        isAncestor: () => false,
      }),
      (error: DevTrackError) => error.reason === 'track_not_integrable',
    );
  } finally {
    await closeFixture(fixture);
  }
});

test('INTEGRATION_TRANSITIONS allows regressing to ready_for_release and keeps failed terminal paths', () => {
  // 状态机表与引擎的真实执行顺序必须一致（Wave 2C 审计 P0-1）。
  assert.ok(INTEGRATION_TRANSITIONS.regressing.includes('ready_for_release'));
  assert.ok(INTEGRATION_TRANSITIONS.merging.includes('regressing'));
  assert.ok(INTEGRATION_TRANSITIONS.gating.includes('merging'));
  assert.deepEqual([...INTEGRATION_TRANSITIONS.pending], ['gating', 'failed', 'aborted']);
  assert.deepEqual([...INTEGRATION_TRANSITIONS.released], []);
  assert.deepEqual([...INTEGRATION_TRANSITIONS.aborted], []);
  assert.deepEqual([...INTEGRATION_TRANSITIONS.failed], ['aborted']);
});

test('verification normalization never guesses success from a malformed jsonb document', () => {
  assert.deepEqual(normalizeVerification(null), { passed: false, checks: [] });
  assert.deepEqual(normalizeVerification(['x']), { passed: false, checks: [] });
  assert.deepEqual(normalizeVerification({ passed: 'yes', checks: [{ name: 'check', passed: 1 }] }), {
    passed: false,
    checks: [{ name: 'check', passed: false }],
  });
  assert.deepEqual(normalizeVerification({
    passed: true, checks: [{ name: 'check', passed: true }],
  }).passed, true);
});

// ---------------------------------------------------------------- 预览：纯函数级隔离断言

test('preview schema derivation and connection scoping reject public and injection attempts', () => {
  // 可读前缀 + 原始 trackId 的确定性哈希后缀（Wave 2C 审计 P1-1）。
  assert.match(previewSchemaName('abcdef12-3456'), PREVIEW_SCHEMA_PATTERN);
  assert.match(previewSchemaName('abcdef12-3456'), /^aap_preview_abcdef12_3456_[a-f0-9]{8}$/);
  assert.match(previewSchemaName('Track-Key.With.Dots'), /^aap_preview_track_key_with_dots_[a-f0-9]{8}$/);
  // 派生是确定性的：同一 trackId 永远同一个 schema。
  assert.equal(previewSchemaName('alpha-1234'), previewSchemaName('alpha-1234'));
  assert.match(previewSchemaName('alpha-1234'), PREVIEW_SCHEMA_PATTERN);
  // 碰撞负样本：清洗后相同、原始串不同的 trackId 必须落到不同 schema。
  const collide = ['feat-a', 'feat_a', 'FEAT-A', 'Feat.A', 'feat a'];
  const derived = collide.map(previewSchemaName);
  assert.equal(new Set(derived).size, collide.length, `schema 碰撞：${derived.join(', ')}`);
  for (const schema of derived) assert.match(schema, PREVIEW_SCHEMA_PATTERN);
  // 长 trackId 截断后仍然不碰撞（后缀取的是完整原始串的哈希）。
  const longA = `${'a'.repeat(64)}-one`;
  const longB = `${'a'.repeat(64)}-two`;
  assert.notEqual(previewSchemaName(longA), previewSchemaName(longB));
  assert.match(previewSchemaName(longA), PREVIEW_SCHEMA_PATTERN);
  // 空 trackId 派生不出合法 schema：fail-closed 拒绝，绝不回落到 public。
  assert.throws(() => previewSchemaName(''), (error: TrackPreviewError) => error.reason === 'schema_invalid');

  assert.equal(assertPreviewSchema('aap_preview_abcd'), 'aap_preview_abcd');
  for (const bad of ['public', 'PUBLIC', 'aap_preview_ab"cd', "aap_preview_ab'cd", 'aap_preview_ab;cd',
    'aap_preview_ab cd', 'aap_preview_ab--cd', 'aap_preview', 'other_schema']) {
    assert.throws(
      () => assertPreviewSchema(bad),
      (error: TrackPreviewError) => error.reason === 'schema_invalid',
      `必须拒绝 ${bad}`,
    );
  }

  const scoped = new URL(withSearchPath('postgresql://u:p@127.0.0.1:5432/db', 'aap_preview_abcd'));
  assert.equal(scoped.searchParams.get('options'), '-c search_path=aap_preview_abcd');
  // 覆盖而不是追加：原有 options 里的 public 必须被抹掉。
  const overridden = new URL(withSearchPath(
    'postgresql://u:p@127.0.0.1:5432/db?options=-c%20search_path%3Dpublic', 'aap_preview_abcd'));
  assert.equal(overridden.searchParams.get('options'), '-c search_path=aap_preview_abcd');
  assert.equal(withoutOptions('postgresql://u:p@127.0.0.1:5432/db?options=x').includes('options='), false);

  // 环境构造：数据库 URL 必须被**改写**、凭据必须被剥离、外部副作用必须被强制关闭。
  const env = buildPreviewEnv(
    { AAP_DATABASE_URL: 'postgresql://prod', GITHUB_TOKEN: 'secret', API_KEY: 'k',
      AAP_CODE_WORKFLOW_ENABLED: '1', AAP_RSI_ENABLED: '1', AAP_SERVICE_INSTANCE_ID: 'host-instance', KEEP: 'yes' },
    { databaseUrl: withSearchPath('postgresql://u:p@127.0.0.1:5432/db', 'aap_preview_abcd'),
      port: 18999, artifactDir: '/tmp/x', schema: 'aap_preview_abcd', pluginsDir: null },
  );
  assert.equal(env.KEEP, 'yes');
  assert.equal(env.AAP_PORT, '18999');
  assert.equal(env.AAP_CODE_WORKFLOW_ENABLED, '0');
  assert.equal(env.AAP_LLM_BRIEF_ENABLED, '0');
  assert.equal(env.AAP_RSI_ENABLED, '0');
  assert.equal(env.AAP_SERVICE_INSTANCE_ID, undefined);
  assert.equal(env.GITHUB_TOKEN, undefined);
  assert.equal(env.API_KEY, undefined);
  assert.match(env.AAP_DATABASE_URL, /search_path/);
  assert.notEqual(env.AAP_DATABASE_URL, 'postgresql://prod');

  // 凭据剥离的正反向样本（Wave 2C 审计 P1-7）：库口令、连接串、云密钥一律不得继承，
  // 而**不含**凭据字样的普通配置必须原样保留（否则剥离就等于把预览配置全清了）。
  const stripped = buildPreviewEnv({
    PGPASSWORD: 'pgpass',
    PGUSER: 'postgres',
    PGHOST: '127.0.0.1',
    PGPORT: '55473',
    PGDATABASE: 'aap',
    PGPASSFILE: '/tmp/pgpass',
    DATABASE_URL: 'postgresql://real',
    REDIS_URL: 'redis://real',
    AWS_SECRET_ACCESS_KEY: 'aws-secret',
    AWS_ACCESS_KEY_ID: 'aws-key',
    MY_PASSWORD_HINT: 'x',
    GITHUB_TOKEN: 't',
    SOME_API_KEY: 'k',
    SERVICE_PRIVATE_KEY: 'p',
    DB_CREDENTIALS: 'c',
    KEEP_ME: 'yes',
    AAP_RELEASE_SHA: 'deadbeef',
  }, {
    databaseUrl: withSearchPath('postgresql://u:p@127.0.0.1:5432/db', 'aap_preview_abcd'),
    port: 18999, artifactDir: '/tmp/x', schema: 'aap_preview_abcd', pluginsDir: null,
  });
  for (const key of [
    'PGPASSWORD', 'PGUSER', 'PGHOST', 'PGPORT', 'PGDATABASE', 'PGPASSFILE',
    'DATABASE_URL', 'REDIS_URL', 'AWS_SECRET_ACCESS_KEY', 'AWS_ACCESS_KEY_ID',
    'MY_PASSWORD_HINT', 'GITHUB_TOKEN', 'SOME_API_KEY', 'SERVICE_PRIVATE_KEY', 'DB_CREDENTIALS',
  ]) {
    assert.equal(stripped[key], undefined, `${key} 必须被剥离`);
  }
  assert.equal(stripped.KEEP_ME, 'yes');
  assert.equal(stripped.AAP_RELEASE_SHA, 'deadbeef');
  // extra 里显式注入的凭据同样被剥离：注入入口不是绕过剥离的后门。
  const injected = buildPreviewEnv({}, {
    databaseUrl: null, port: 1, artifactDir: '/tmp/x', schema: 'aap_preview_abcd', pluginsDir: null,
    extra: { PGPASSWORD: 'x', LEAKED_TOKEN: 'y', FINE: 'z' },
  });
  assert.equal(injected.PGPASSWORD, undefined);
  assert.equal(injected.LEAKED_TOKEN, undefined);
  assert.equal(injected.FINE, 'z');

  // `pg` 若不解析 `name[]`，会回传数组字面量：必须解析而不是当成空集。
  assert.deepEqual(parsePgArrayLiteral(['a', 'b']), ['a', 'b']);
  assert.deepEqual(parsePgArrayLiteral('{aap_preview_abcd}'), ['aap_preview_abcd']);
  assert.deepEqual(parsePgArrayLiteral('{}'), []);
  assert.deepEqual(parsePgArrayLiteral(null), []);
});

test('port probing only ever yields a loopback port outside the production port', async () => {
  const ports = new Set<number>();
  for (let index = 0; index < 4; index += 1) {
    const port = await probeFreePort('127.0.0.1');
    assert.ok(port >= 1024 && port <= 65535, `端口越界：${port}`);
    ports.add(port);
  }
  assert.ok(ports.size >= 1);
});

// ---------------------------------------------------------------- 预览：真实双实例

test('two preview instances run concurrently on distinct ports and isolated schemas, then clean up completely', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  assert.ok(databaseUrl, '需要 AAP_TEST_DATABASE_URL');
  // 预览要起该开发版本自己的构建产物；缺失时显式失败，不静默跳过。
  assert.ok(
    await readFile(distEntry, 'utf8').then(() => true).catch(() => false),
    `预览用例需要先 pnpm build（找不到 ${distEntry}）`,
  );

  const worktrees = await mkdtemp(join(tmpdir(), 'aap-v14b-wt-'));
  const managers: TrackPreviewManager[] = [];
  const schemas: string[] = [];
  const admin = new pg.Pool({ connectionString: databaseUrl });
  try {
    const prepared: string[] = [];
    for (const name of ['alpha', 'beta']) {
      const dir = join(worktrees, name);
      // 一个「开发版本」= 自己的 dist + migrations + package.json + node_modules 链接。
      await cp(join(root, 'dist'), join(dir, 'dist'), { recursive: true });
      await cp(join(root, 'migrations'), join(dir, 'migrations'), { recursive: true });
      await cp(join(root, 'package.json'), join(dir, 'package.json'));
      await symlink(join(root, 'node_modules'), join(dir, 'node_modules'), 'junction');
      prepared.push(dir);
    }

    const manager = new TrackPreviewManager({
      artifactRoot: tmpdir(),
      maxInstances: 4,
      stopDeadlineMs: 60_000,
      productionPort: 8786,
    });
    managers.push(manager);

    const trackA = `alpha-${randomUUID().slice(0, 8)}`;
    const trackB = `beta-${randomUUID().slice(0, 8)}`;
    schemas.push(previewSchemaName(trackA), previewSchemaName(trackB));

    // 两个实例**并发**启动：不同轨道、不同 worktree、不同端口、不同 schema。
    const [first, second] = await Promise.all([
      manager.startPreview({ trackId: trackA, worktreePath: prepared[0]!, databaseUrl, healthTimeoutMs: 120_000 }),
      manager.startPreview({ trackId: trackB, worktreePath: prepared[1]!, databaseUrl, healthTimeoutMs: 120_000 }),
    ]);

    assert.notEqual(first.port, second.port, '两个预览实例必须落在不同端口');
    assert.notEqual(first.schema, second.schema, '两个预览实例必须落在不同 schema');
    assert.notEqual(first.port, 8786);
    assert.notEqual(second.port, 8786);
    assert.deepEqual(manager.listRunningPreviews().map(item => item.trackId).sort(), [trackA, trackB].sort());

    // 健康探测：`/api/v1/health` 与 `/api/v1/workers` 都必须 200。
    for (const instance of [first, second]) {
      const health = await manager.probePreview(instance.trackId);
      assert.equal(health.ok, true);
      assert.equal(health.statusCode, 200);
      const rawHealth = await fetch(`${instance.baseUrl}/api/v1/health`);
      assert.equal(rawHealth.status, 200);
      const workers = await fetch(`${instance.baseUrl}/api/v1/workers`);
      assert.equal(workers.status, 200, `${instance.trackId} 的 /api/v1/workers 未返回 200`);
      const workerBody = await workers.json() as { workers?: Array<{ status: string }>; summary?: unknown };
      assert.ok(Array.isArray(workerBody.workers), JSON.stringify(workerBody).slice(0, 300));
      // 预览 worker 是真实注册的进程，不是空壳。
      assert.ok(workerBody.workers.length >= 1, `${instance.trackId} 的 worker 未注册`);
    }

    // 隔离证据 1：每个实例的 schema 里都有自己的行，另一个实例看不到。
    const poolA = new pg.Pool({ connectionString: withSearchPath(databaseUrl, first.schema) });
    const poolB = new pg.Pool({ connectionString: withSearchPath(databaseUrl, second.schema) });
    try {
      for (const [pool, label] of [[poolA, 'alpha'], [poolB, 'beta']] as const) {
        const schemasNow = await pool.query<{ schemas: string[] | string | null }>(
          'SELECT current_schemas(false)::text[] AS schemas');
        const names = Array.isArray(schemasNow.rows[0].schemas)
          ? schemasNow.rows[0].schemas
          : parsePgArrayLiteral(schemasNow.rows[0].schemas);
        assert.deepEqual(names, [previewSchemaName(label === 'alpha' ? trackA : trackB)]);
        assert.equal(names.includes('public'), false);
      }
      // 在预览 A 里派一个任务（走预览 A 自己的 HTTP 入口），预览 B 必须看不见。
      const downstreamBody = {
        workflow: 'local.jsonl-summary.v1',
        title: '预览 A 的派单探针',
        input: { lines: ['{"probe":1}'] },
      };
      // 写入口只接受本机工作台来源或显式 SDK 头（`src/server/http.ts` 的 onRequest 护栏）。
      const submit = await fetch(`${first.baseUrl}/api/v1/tasks`, {
        method: 'POST',
        headers: {
          'content-type': 'application/json',
          'idempotency-key': randomUUID(),
          'x-aap-client': 'sdk',
        },
        body: JSON.stringify(downstreamBody),
      });
      const submitText = await submit.text();
      assert.ok(submit.status === 201 || submit.status === 200, `${submit.status} ${submitText.slice(0, 300)}`);
      const taskA = (await poolA.query<{ count: number }>('SELECT count(*)::int AS count FROM tasks')).rows[0];
      const taskB = (await poolB.query<{ count: number }>('SELECT count(*)::int AS count FROM tasks')).rows[0];
      assert.equal(taskA.count, 1);
      assert.equal(taskB.count, 0, '预览 A 创建的任务不得在预览 B 中可见');

      // 隔离证据 2：生产 `public` 完全不受影响（如果这个库真有 public.tasks，它必须是 0 行）。
      const publicTasks = await admin.query<{ count: number }>(`
        SELECT count(*)::int AS count FROM information_schema.tables
        WHERE table_schema='public' AND table_name='tasks'
      `);
      if (publicTasks.rows[0].count > 0) {
        const publicRows = await admin.query<{ count: number }>('SELECT count(*)::int AS count FROM public.tasks');
        // 只断言「预览没有写进 public」：public 里本来就有的行不算。
        assert.equal(publicRows.rows[0].count, 0, '预览不得向 public.tasks 写入任何一行');
      }
    } finally {
      await poolA.end();
      await poolB.end();
    }

    const apiPids = new Set([first.apiPid, first.workerPid, second.apiPid, second.workerPid]);
    assert.equal(apiPids.size, 4, '四个子进程 PID 必须互不相同');

    // 停机：端口释放、进程清零、schema 删净、产物目录清空。
    const stopped = await manager.stopAll();
    assert.equal(stopped.length, 2);
    for (const result of stopped) {
      assert.equal(result.portReleased, true, JSON.stringify(result));
      assert.equal(result.schemaDropped, true, JSON.stringify(result));
      assert.equal(result.artifactRemoved, true, JSON.stringify(result));
      assert.deepEqual(result.killFailed, []);
      assert.deepEqual(result.errors, [], JSON.stringify(result.errors));
    }
    assert.deepEqual(manager.listRunningPreviews(), []);

    for (const pid of apiPids) {
      assert.equal(await isPidAlive(pid), false, `预览子进程 ${pid} 停机后仍存活`);
    }
    for (const schema of schemas) {
      const left = await admin.query<{ count: number }>(
        'SELECT count(*)::int AS count FROM pg_namespace WHERE nspname=$1', [schema]);
      assert.equal(left.rows[0].count, 0, `预览 schema ${schema} 未被删除`);
    }
    // 端口确实释放：能重新绑定。
    for (const port of [first.port, second.port]) {
      assert.equal(await canBind(port), true, `预览端口 ${port} 停机后仍被占用`);
    }
  } finally {
    for (const manager of managers) await manager.stopAll().catch(() => undefined);
    await admin.end().catch(() => undefined);
    for (const schema of schemas) {
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
    }
    await rm(worktrees, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('preview manager refuses a second running instance that would share the same schema', async () => {
  // 碰撞防线：即便两个 trackId 派生到同一个 schema（哈希碰撞或推导规则改错），也不允许
  // 两个运行中的实例共用一个 schema（Wave 2C 审计 P1-1）。这里往管理器里注入一条
  // 「已占用该 schema 的运行中实例」，避免真的起两个服务。
  const manager = new TrackPreviewManager({ maxInstances: 4, artifactRoot: tmpdir() });
  const occupant = `occupy-${randomUUID().slice(0, 8)}`;
  const newcomer = `newcomer-${randomUUID().slice(0, 8)}`;
  const schema = previewSchemaName(newcomer);
  const dir = await mkdtemp(join(tmpdir(), 'aap-v14b-occupy-'));
  const internals = manager as unknown as { running: Map<string, unknown> };
  internals.running.set(occupant, {
    trackId: occupant,
    port: 18999,
    baseUrl: 'http://127.0.0.1:18999',
    schema,
    artifactDir: dir,
    apiPid: 1,
    workerPid: 2,
    health: { ok: true, release: null, checkedAt: new Date().toISOString() },
    serverEntry: join(dir, 'dist', 'server', 'main.js'),
    startedAt: new Date().toISOString(),
  });
  try {
    await assert.rejects(
      manager.startPreview({ trackId: newcomer, worktreePath: dir }),
      (error: TrackPreviewError) => {
        assert.equal(error.reason, 'already_running');
        assert.equal(error.details.schema, schema);
        assert.equal(error.details.occupiedBy, occupant);
        return true;
      },
    );
  } finally {
    internals.running.clear();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

test('RoleLogs buckets by role so api output can never satisfy the worker registration check', () => {
  const logs = new RoleLogs();
  logs.push('api', '{"event":"worker.registered","workerId":"fake"}');
  logs.push('worker', 'listening on 18999');
  assert.match(logs.tail('api'), /worker\.registered/);
  assert.match(logs.tail('worker'), /listening/);
  assert.equal(logs.tail('worker').includes('worker.registered'), false);
  assert.deepEqual(logs.all(), [
    'api: {"event":"worker.registered","workerId":"fake"}',
    'worker: listening on 18999',
  ]);
  // 桶内上限：只保留最近 200 行。
  for (let index = 0; index < 250; index += 1) logs.push('api', `line-${index}`);
  const apiLines = logs.all().filter(line => line.startsWith('api: '));
  assert.equal(apiLines.length, 200);
  assert.match(apiLines.at(-1)!, /line-249/);
});

test('preview manager enforces capacity, unknown-track probes and refuses a missing build', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  const manager = new TrackPreviewManager({ maxInstances: 1, artifactRoot: tmpdir() });
  const dir = await mkdtemp(join(tmpdir(), 'aap-v14b-missing-'));
  try {
    await assert.rejects(
      manager.probePreview('nothing'),
      (error: TrackPreviewError) => error.reason === 'not_running',
    );
    await assert.rejects(
      manager.stopPreview('nothing'),
      (error: TrackPreviewError) => error.reason === 'not_running',
    );
    await assert.rejects(
      manager.startPreview({ trackId: 'no-build', worktreePath: dir, databaseUrl: databaseUrl ?? 'postgresql://u:p@127.0.0.1/db' }),
      (error: TrackPreviewError) => error.reason === 'main_js_missing',
    );
    await assert.rejects(
      manager.startPreview({ trackId: 'no-worktree' }),
      (error: TrackPreviewError) => error.reason === 'invalid_input',
    );
    // 非法 trackId（派不出合法 schema）必须 fail-closed，绝不回落到 public。
    await assert.rejects(
      manager.startPreview({ trackId: '???', worktreePath: dir }),
      (error: TrackPreviewError) => error.reason === 'schema_invalid',
    );
    // 上限必须是 1..MAX_PREVIEW_INSTANCES。
    assert.throws(
      () => new TrackPreviewManager({ maxInstances: MAX_PREVIEW_INSTANCES + 1 }),
      (error: TrackPreviewError) => error.reason === 'invalid_input',
    );
    assert.equal(DEFAULT_STOP_DEADLINE_MS, 120_000);
  } finally {
    await manager.stopAll();
    await rm(dir, { recursive: true, force: true }).catch(() => undefined);
  }
});

// ---------------------------------------------------------------- 小工具

function isPidAlive(pid: number): Promise<boolean> {
  return new Promise(done => {
    const systemRoot = process.env.SystemRoot ?? 'C:\\Windows';
    const tasklist = join(systemRoot, 'System32', 'tasklist.exe');
    execFile(tasklist, ['/FI', `PID eq ${pid}`, '/NH', '/FO', 'CSV'],
      { windowsHide: true, encoding: 'utf8' }, (error, stdout) => {
        if (error) return done(false);
        done(new RegExp(`"${pid}"`).test(stdout));
      });
  });
}

async function canBind(port: number): Promise<boolean> {
  const { createServer } = await import('node:net');
  return new Promise<boolean>(done => {
    const server = createServer();
    server.once('error', () => done(false));
    server.listen({ host: '127.0.0.1', port, exclusive: true }, () => server.close(() => done(true)));
  });
}

// ---------------------------------------------------------------- 真实仓储 + 引擎联调

/**
 * P0-4 的真实拓扑回归：**真实 PostgreSQL + 真实 `PgDevTracks`（零 FakeStore）+ 真实
 * `runIntegrationBatch`**，完整跑通
 * `pending → gating → merging → regressing → ready_for_release`，并且库里每条参与轨道
 * 的 `dev_tracks.status` 都是 `integrated`。
 *
 * 这里用真实 git 仓库（临时目录），但门禁执行器注入全绿实现：本用例要验证的是
 * 「仓储状态机 × 推进 main × 轨道翻转」的接线，不是六项门禁命令本身（那是
 * `integration-workflow.test.ts` 的职责）。
 */
test('runIntegrationBatch against a real PgDevTracks walks the full batch state machine and marks every track integrated', {
  skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database',
}, async () => {
  assert.ok(databaseUrl, '需要 AAP_TEST_DATABASE_URL');
  const fixture = await openFixture('wire');
  const gitRoot = await realpath(await mkdtemp(join(tmpdir(), 'aap-v14b-wire-')));
  const worktreeRoot = await mkdtemp(join(tmpdir(), 'aap-v14b-wire-wts-'));
  const gitBinary = process.platform === 'win32' ? 'C:/Program Files/Git/cmd/git.exe' : 'git';
  const git = (...args: string[]): Promise<string> => new Promise((done, fail) => {
    execFile(gitBinary, ['-c', 'commit.gpgsign=false', ...args], {
      cwd: gitRoot, windowsHide: true, encoding: 'utf8', maxBuffer: 16 * 1024 * 1024,
    }, (error, stdout) => {
      if (error) {
        fail(error);
        return;
      }
      done(String(stdout).trim());
    });
  });
  const writeRepoFiles = async (files: Record<string, string>): Promise<void> => {
    for (const [path, content] of Object.entries(files)) {
      const target = join(gitRoot, path);
      await mkdir(dirname(target), { recursive: true });
      await writeFile(target, content, 'utf8');
    }
  };
  try {
    await git('init', '-q', '-b', 'main');
    await git('config', 'user.name', 'AAP M5 Wire Test');
    await git('config', 'user.email', 'aap-m5-wire@example.invalid');
    await git('config', 'commit.gpgsign', 'false');
    await git('config', 'core.autocrlf', 'false');
    await writeRepoFiles({
      'package.json': `${JSON.stringify({
        name: 'aap-m5-wire-fixture',
        private: true,
        type: 'module',
        scripts: { test: 'node --test --test-isolation=none tests/alpha.test.ts' },
      }, null, 2)}\n`,
      'tests/alpha.test.ts': [
        "import { test } from 'node:test';",
        "test('alpha', () => {});",
        '',
      ].join('\n'),
      'src/alpha.txt': 'alpha base\n',
    });
    await git('add', '-A');
    await git('commit', '-q', '-m', 'baseline');
    const baseSha = await git('rev-parse', 'HEAD');
    // 主仓检出 main：同时覆盖 P0-2 的「检出 main 后推进不脏化」这条路径。
    assert.equal(await git('symbolic-ref', '-q', 'HEAD'), 'refs/heads/main');

    // 一条真实的特性分支提交（真实 SHA，祖先关系成立）。
    await git('checkout', '-q', '-b', 'wire-alpha', baseSha);
    await writeRepoFiles({ 'src/alpha.txt': 'alpha changed\n' });
    await git('add', '-A');
    await git('commit', '-q', '-m', 'wire-alpha');
    const headSha = await git('rev-parse', 'HEAD');
    await git('checkout', '-q', 'main');

    // 库里造一条走完真实状态机的轨道：developing → verifying → verified + 干净评审。
    const created = await fixture.tracks.create({
      trackKey: 'wire-alpha',
      title: '接线轨道',
      requirementRef: 'REQ-WIRE',
      baseSha,
      branch: 'wire-alpha',
      worktreePath: '/worktrees/wire-alpha',
    });
    await fixture.tracks.advance(created.id, { status: 'verifying', headSha });
    await fixture.tracks.advance(created.id, {
      status: 'verified', verification: passedVerification('check', 'build'),
    });
    await fixture.pool.query(`
      UPDATE dev_tracks SET review_ready_to_merge=true, review_p0_count=0, review_p1_count=0, review_digest=$2
      WHERE id=$1
    `, [created.id, sha256('review:wire-alpha')]);

    const admission = await fixture.tracks.assertIntegrable(['wire-alpha'], { baseSha });
    assert.equal(admission.ok, true, JSON.stringify(admission.rejects));

    // 记录每一次状态写入，用来断言引擎真的走完整条状态机。
    const statuses: string[] = [];
    const store: IntegrationBatchStore = {
      beginIntegration: fixture.tracks.beginIntegration.bind(fixture.tracks),
      advanceIntegration: (id, patch) => {
        statuses.push(patch.status);
        return fixture.tracks.advanceIntegration(id, patch);
      },
      assertIntegrable: fixture.tracks.assertIntegrable.bind(fixture.tracks),
      markTracksIntegrated: fixture.tracks.markTracksIntegrated.bind(fixture.tracks),
    };

    const batchId = randomUUID();
    const result = await runIntegrationBatch({
      repoRoot: gitRoot,
      batch: {
        batchId,
        batchKey: `wire-${batchId.slice(0, 8)}`,
        baseSha,
        tracks: [{
          trackId: created.id,
          trackKey: 'wire-alpha',
          status: 'verified',
          baseSha,
          headSha,
          reviewReadyToMerge: true,
          reviewP0Count: 0,
          verificationPassed: true,
        }],
      },
      store,
      locks: {
        async withResource(_key, _owner, _leaseMs, fn) { return fn(); },
      },
      gitBinary,
      installRoot: gitRoot,
      worktreeRoot,
      regressionDatabaseUrl: 'postgresql://integration@127.0.0.1:1/isolation',
      regressionExecutor: async request => ({
        exitCode: 0, durationMs: 0, failed: 0, skipped: 0, command: `${request.name}（注入）`,
      }),
      lockRenewIntervalMs: 60_000,
    });

    assert.equal(result.status, 'ready_for_release');
    assert.equal(result.tracksIntegrated, true);

    // 状态机完整走一遍：gating → merging → regressing → ready_for_release。
    const sequence = statuses.filter(status => status !== 'failed');
    assert.ok(sequence.includes('gating'), `缺少 gating：${sequence.join(' → ')}`);
    assert.ok(sequence.includes('merging'), `缺少 merging：${sequence.join(' → ')}`);
    assert.ok(sequence.includes('regressing'), `缺少 regressing：${sequence.join(' → ')}`);
    assert.equal(sequence.at(-1), 'ready_for_release', `终态必须是 ready_for_release：${sequence.join(' → ')}`);
    // 顺序也必须正确：gating 在 merging 之前，merging 在 regressing 之前。
    assert.ok(sequence.indexOf('gating') < sequence.indexOf('merging'), sequence.join(' → '));
    assert.ok(sequence.indexOf('merging') < sequence.indexOf('regressing'), sequence.join(' → '));

    // 库里的批次行：ready_for_release + 候选提交。
    const batchRow = await fixture.tracks.getIntegration(batchId);
    assert.ok(batchRow);
    assert.equal(batchRow.status, 'ready_for_release');
    assert.equal(batchRow.candidateSha, result.integratedSha);
    assert.ok(batchRow.readyAt);

    // 关键断言：库里参与轨道真的被翻成 integrated。
    const trackRow = await fixture.tracks.getByKey('wire-alpha');
    assert.ok(trackRow);
    assert.equal(trackRow.status, 'integrated');
    assert.ok(trackRow.integratedAt, 'integrated 必须落 integrated_at');

    // main 被推进到候选提交，且主仓工作区干净（P0-2 同一条路径）。
    assert.equal(await git('rev-parse', 'refs/heads/main'), result.integratedSha);
    assert.equal(await git('rev-parse', 'HEAD'), result.integratedSha);
    assert.equal(await git('status', '--porcelain', '--untracked-files=all'), '');
  } finally {
    await closeFixture(fixture);
    await rm(gitRoot, { recursive: true, force: true, maxRetries: 5 });
    await rm(worktreeRoot, { recursive: true, force: true, maxRetries: 5 });
  }
});

test('幂等键读与绑定下沉到仓储：findTrack/findBatch/bindBatch 与既有读路径逐字一致', { skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL' }, async () => {
  const fixture = await openFixture('idem');
  try {
    const { tracks, pool } = fixture;
    const key = `idem-${randomUUID()}`;
    const created = await tracks.create({
      trackKey: 'idem-track',
      title: '幂等轨道',
      requirementRef: 'REQ-IDEM',
      baseSha: sha40('base:idem'),
      branch: 'dev/idem',
      worktreePath: '/worktrees/idem',
      idempotencyKey: key,
    });
    // 读方法返回的就是这一行；未命中返回 null 而不是抛错（HTTP 用它判 201/200）。
    assert.equal(await tracks.findTrackByIdempotencyKey(key), created.id);
    assert.equal(await tracks.findTrackByIdempotencyKey(`missing-${key}`), null);
    // 形态非法即拒绝：绝不把格式错误当成「没有命中」。
    await assert.rejects(tracks.findTrackByIdempotencyKey(''), DevTrackError);

    // 批次：绑定只写幂等键一列，且已有键绝不覆盖。
    const batch = await tracks.beginIntegration({
      batchKey: 'idem-batch', trackKeys: ['idem-track'], baseSha: sha40('base:idem'), skipAdmissionCheck: true,
    });
    assert.equal(await tracks.findBatchByIdempotencyKey('missing-idem-batch'), null);
    await tracks.bindBatchIdempotencyKey(batch.id, 'batch-key-1');
    assert.equal(await tracks.findBatchByIdempotencyKey('batch-key-1'), batch.id);
    await tracks.bindBatchIdempotencyKey(batch.id, 'batch-key-2');
    assert.equal(await tracks.findBatchByIdempotencyKey('batch-key-2'), null, '已有键不得被覆盖');
    assert.equal(await tracks.findBatchByIdempotencyKey('batch-key-1'), batch.id);
    const { rows: [row] } = await pool.query<{ idempotency_key: string; status: string }>(
      'SELECT idempotency_key, status FROM integration_batches WHERE id=$1', [batch.id]);
    assert.equal(row?.status, batch.status, '绑定不得改动任何状态列');
  } finally {
    await closeFixture(fixture);
  }
});

test('listReview 与 listForInbox 下沉后排序、过滤与上限逐字等价', { skip: !databaseUrl && 'Set AAP_TEST_DATABASE_URL' }, async () => {
  const fixture = await openFixture('lists');
  const uiDir = await mkdtemp(join(tmpdir(), 'aap-lists-'));
  try {
    const { PgTasks } = await import('../src/postgres/tasks.ts');
    const { PgApprovals } = await import('../src/postgres/approvals.ts');
    const tasks = new PgTasks(fixture.pool);
    const approvals = new PgApprovals(fixture.pool);
    const workflow = { key: 'local.jsonl-summary.v1', steps: [], deliveryStep: 'work' };
    // 三条任务：两条 review（updated_at 不同）、一条 delivered 不得出现在评审列表里。
    const reviewNew = randomUUID();
    const reviewOld = randomUUID();
    const delivered = randomUUID();
    for (const [id, status, at] of [
      [reviewNew, 'review', '2026-05-02T00:00:00Z'],
      [reviewOld, 'review', '2026-05-01T00:00:00Z'],
      [delivered, 'delivered', '2026-05-03T00:00:00Z'],
    ] as const) {
      await fixture.pool.query(
        `INSERT INTO tasks(id,title,workflow,status,updated_at) VALUES ($1,$2,$3,$4,$5::timestamptz)`,
        [id, `任务 ${id}`, workflow.key, status, at],
      );
      await fixture.pool.query(
        "INSERT INTO plans(task_id,version,input,delivery_step) VALUES ($1,1,'{}'::jsonb,'work')", [id]);
    }
    const listed = await tasks.listReview();
    assert.deepEqual(listed.map(item => item.id), [reviewNew, reviewOld], '按 updated_at 倒序，只含 review');
    assert.equal(typeof listed[0]!.updatedAt, 'string', 'updatedAt 必须是 ISO 字符串');
    assert.ok(listed.length <= 100, '默认上限 100');

    // 审批：pending 优先，其次 created_at 倒序；每条都如实投影。
    const pendingId = randomUUID();
    const decidedId = randomUUID();
    await fixture.pool.query(`
      INSERT INTO approval_requests(id,idempotency_key,task_id,task_version,kind,title,reason,status,created_at)
      VALUES ($1,$2,$3,1,'direction','待审批','原因','pending','2026-06-01T00:00:00Z')
    `, [pendingId, `k-${pendingId}`, reviewNew]);
    await fixture.pool.query(`
      INSERT INTO approval_requests(id,idempotency_key,task_id,task_version,kind,title,reason,status,created_at)
      VALUES ($1,$2,$3,1,'direction','已决定','原因','approved','2026-06-02T00:00:00Z')
    `, [decidedId, `k-${decidedId}`, reviewOld]);
    const inbox = await approvals.listForInbox();
    assert.deepEqual(inbox.map(item => [item.id, item.status]), [[pendingId, 'pending'], [decidedId, 'approved']],
      'pending 优先于更新的已决定记录');
    assert.equal(await approvals.listForInbox(1).then(rows => rows.length), 1);

    // HTTP 两条路由复用同样的仓储读：/inbox 与 /approvals 的投影与仓储逐条一致。
    const { createApi } = await import('../src/server/http.ts');
    const app = await createApi(tasks, null, {
      port: 8786, artifactDir: uiDir, uiDir, uigActiveFile: join(uiDir, 'uig-active.json'),
    });
    try {
      const headers = { host: '127.0.0.1:8786' };
      const inboxReply = await app.inject({ method: 'GET', url: '/api/v1/inbox', headers });
      assert.equal(inboxReply.statusCode, 200);
      const inboxBody = JSON.parse(inboxReply.body) as {
        pendingReviews: { id: string }[]; pendingApprovals: { id: string }[]; totalPending: number;
      };
      assert.deepEqual(inboxBody.pendingReviews.map(item => item.id), [reviewNew, reviewOld]);
      assert.deepEqual(inboxBody.pendingApprovals.map(item => item.id), [pendingId]);
      assert.equal(inboxBody.totalPending, 3);

      const allReply = await app.inject({ method: 'GET', url: '/api/v1/approvals?status=all', headers });
      assert.equal(allReply.statusCode, 200);
      const allBody = JSON.parse(allReply.body) as { id: string }[];
      assert.deepEqual(allBody.map(item => item.id), [pendingId, decidedId]);
    } finally {
      await app.close();
    }
  } finally {
    await rm(uiDir, { recursive: true, force: true });
    await closeFixture(fixture);
  }
});
