import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import pg from 'pg';
import { createClient, OPS_TOKEN_HEADER } from '@aap/sdk';
import { createApi } from '../src/server/http.ts';
import { createOpsGuard, resolveOpsTokenFromEnv } from '../src/server/routes/auth.ts';
import { migrate } from '../src/postgres/migrate.ts';
import { PgTasks } from '../src/postgres/tasks.ts';
import { PgAutoPolicy } from '../src/postgres/auto-policy.ts';
import { PgDevTracks, type DevTrackStatus } from '../src/postgres/dev-tracks.ts';
import {
  devTrackSummaryOf, emptyDevTrackSummary, emptyIntegrationSummary, integrationSummaryOf,
} from '../src/server/routes/projections.ts';
import { isTcbProtected } from '../src/rsi/policy.ts';

/**
 * M7 Wave 2A：三项后端收敛与安全加固的回归。
 *
 * 本套件分四块：
 * 1. `readControl` 的 fail-closed（删掉控制行 ≠ 解除熔断）；
 * 2. `summarizeTracks` / `summarizeIntegrations` 的 `GROUP BY` 下推（真实 PG，
 *    含超过列表上限与空表、按 status / baseSha 过滤）；
 * 3. 高危运维写接口的独立凭据通道（含 `timingSafeEqual` 语义与「本机同源浏览器不受影响」）；
 * 4. `src/server/routes/` 与 `src/orchestration/tap-parser.ts` 的 TCB 登记与
 *    「拆出去的路由文件 / 拆出去的判据模块逃不出 TCB」。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

function sha40(seed: string): string {
  return Buffer.from(String(seed).padEnd(40, '0')).toString('hex').slice(0, 40).replace(/[^a-f0-9]/g, 'a');
}

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
  readonly policy: PgAutoPolicy;
  readonly tracks: PgDevTracks;
  readonly uiDir: string;
  close(): Promise<void>;
}

async function fixture(): Promise<Fixture> {
  if (!url) throw new Error('AAP_TEST_DATABASE_URL 未设置。');
  const schema = `aap_m7_sec_${randomUUID().replaceAll('-', '')}`;
  const admin = new pg.Pool({ connectionString: url });
  await admin.query(`CREATE SCHEMA "${schema}"`);
  const pool = new pg.Pool({ connectionString: url, options: `-c search_path=${schema}` });
  const uiDir = await mkdtemp(join(tmpdir(), 'aap-m7-sec-'));
  await migrate(pool);
  return {
    schema, admin, pool,
    tasks: new PgTasks(pool),
    policy: new PgAutoPolicy(pool),
    tracks: new PgDevTracks(pool),
    uiDir,
    async close() {
      await pool.end().catch(() => undefined);
      await rm(uiDir, { recursive: true, force: true }).catch(() => undefined);
      await admin.query(`DROP SCHEMA IF EXISTS "${schema}" CASCADE`).catch(() => undefined);
      await admin.end().catch(() => undefined);
    },
  };
}

// ---------------------------------------------------------------------------
// 1. readControl fail-closed —— 行为用例在 `tests/auto-policy.test.ts`（追加用例）。
//
// 本文件只做一处**跨模块**的收口断言：仓储的兜底与控制行缺失时的默认值必须与
// 「删掉控制行 ≠ 解除熔断」这条结论一致。行为细节（reason / updatedBy / updatedAt
// 与 evaluateAutoRelease 的 blocked_frozen）在那里逐项覆盖，两处不重复枚举。
// ---------------------------------------------------------------------------

test('readControl 的控制行缺失兜底为「已熔断」（行为用例见 tests/auto-policy.test.ts）', { skip }, async () => {
  const f = await fixture();
  try {
    await f.pool.query('DELETE FROM auto_release_control WHERE id = 1');
    const control = await f.policy.readControl();
    assert.equal(control.globalFreeze, true, '删掉控制行不得被解读成「解除熔断」');
    assert.equal(control.updatedBy, 'system');
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// 2. GROUP BY 汇总下推
// ---------------------------------------------------------------------------

/** 直接插一行开发版本（绕过状态机，构造超量 / 任意状态分布需要它）。 */
async function insertTrack(
  pool: pg.Pool,
  trackKey: string,
  status: DevTrackStatus,
  baseSha: string,
): Promise<void> {
  const verified = status === 'verified' || status === 'integrated';
  await pool.query(`
    INSERT INTO dev_tracks(
      id, track_key, title, requirement_ref, base_sha, branch, worktree_path, status,
      head_sha, verified_at, review_ready_to_merge, review_p0_count, review_digest
    ) VALUES ($1,$2,$3,'REQ-summary',$4,$5,$6,$7,$8,$9,$10,0,$11)
  `, [
    randomUUID(), trackKey, `轨道 ${trackKey}`, baseSha, `dev/${trackKey}`, `/wt/${trackKey}`, status,
    verified ? sha40(`head:${trackKey}`) : null,
    verified ? new Date().toISOString() : null,
    status === 'integrated' || status === 'verified',
    status === 'integrated' || status === 'verified' ? 'b'.repeat(64) : null,
  ]);
}

async function insertBatch(
  pool: pg.Pool,
  batchKey: string,
  status: string,
  baseSha: string,
): Promise<void> {
  // 迁移 015 的两条一致性约束必须一并满足，否则插入就被数据库拒绝：
  //  - ready_for_release / released 要求 candidate_sha 与 ready_at 同时存在；
  //  - released 还要求 released_at 与 release 同时存在。
  const readyish = status === 'ready_for_release' || status === 'released';
  const released = status === 'released';
  await pool.query(`
    INSERT INTO integration_batches(
      id, batch_key, target_branch, base_sha, status, track_keys,
      candidate_sha, ready_at, released_at, release
    ) VALUES ($1,$2,'main',$3,$4,'["t1"]'::jsonb,$5,$6,$7,$8)
  `, [
    randomUUID(), batchKey, baseSha, status,
    readyish ? sha40(`candidate:${batchKey}`) : null,
    readyish ? new Date().toISOString() : null,
    released ? new Date().toISOString() : null,
    released ? JSON.stringify({ releaseSha: sha40(`release:${batchKey}`) }) : null,
  ]);
}

test('summarizeTracks 由数据库 GROUP BY 给出，超过 1000 行也不截断', { skip }, async () => {
  const f = await fixture();
  try {
    const base = sha40('summary-base');
    // 空表：六个合法状态键必须全部出现且为 0。
    const empty = await f.tracks.summarizeTracks();
    assert.deepEqual(empty, emptyDevTrackSummary());
    assert.equal(Object.keys(empty.byStatus).length, 6);

    // **超过列表上限**（1001 = MAX_DEV_TRACK_LIST_LIMIT + 1）：下推的意义就在这里。
    // 1000 条 developing + 1 条 verified，总量超出旧实现的读取上界。
    for (let index = 0; index < 1000; index += 1) {
      await insertTrack(f.pool, `bulk-${index}`, 'developing', base);
    }
    await insertTrack(f.pool, 'bulk-verified', 'verified', base);

    const summary = await f.tracks.summarizeTracks();
    assert.equal(summary.total, 1001, 'total 必须是全库真实命中数，不受 1000 截断');
    assert.equal(summary.byStatus.developing, 1000);
    assert.equal(summary.byStatus.verified, 1);
    // 跨状态之和恒等于 total：汇总不允许出现「分项加起来不等于总数」。
    assert.equal(
      Object.values(summary.byStatus).reduce((sum, value) => sum + value, 0),
      summary.total,
    );

    // 旧实现（内存计数）在同一批行上会**少算**：它只看得见 `limit: 1000` 那一页，
    // 而 `ORDER BY updated_at DESC` 让最新插入的 verified 行占掉一个槽位，
    // 于是 developing 只数到 999、total 只数到 1000。两个数字之间的差距就是下推
    // 要解决的全部问题——不是「大约」，而是「分项与总数都会随页大小漂移」。
    const listed = await f.tracks.list({ limit: 1000 });
    const inMemory = devTrackSummaryOf(listed);
    assert.equal(inMemory.total, 1000, '参照实现受列表上限约束');
    assert.equal(inMemory.byStatus.developing, 999, '被截断的那一页让 developing 少算一条');
    assert.equal(inMemory.byStatus.verified, 1);
    assert.equal(summary.total - inMemory.total, 1, '下推版本的 total 多出被截断的那一条');
    assert.equal(summary.byStatus.developing, 1000, '下推版本按数据库里的真实行数计数');

    // 按状态过滤：只数命中的状态。
    const verifiedOnly = await f.tracks.summarizeTracks({ status: 'verified' });
    assert.equal(verifiedOnly.total, 1);
    assert.equal(verifiedOnly.byStatus.verified, 1);
    assert.equal(verifiedOnly.byStatus.developing, 0);

    // 按基线过滤：不同基线互不串味。
    const otherBase = sha40('other-base');
    await insertTrack(f.pool, 'other-base-1', 'abandoned', otherBase);
    const byBase = await f.tracks.summarizeTracks({ baseSha: otherBase });
    assert.equal(byBase.total, 1);
    assert.equal(byBase.byStatus.abandoned, 1);
    const both = await f.tracks.summarizeTracks({ status: 'abandoned', baseSha: base });
    assert.equal(both.total, 0, 'status 与 baseSha 必须同时生效');

    // 非法过滤值与 `list` 同一种错误（同一段校验代码生成），绝不静默当成「没有命中」。
    await assert.rejects(
      () => f.tracks.summarizeTracks({ status: 'not-a-status' as DevTrackStatus }),
      /status 必须是/,
    );
    await assert.rejects(() => f.tracks.summarizeTracks({ baseSha: 'HEAD' }), /baseSha/);
  } finally {
    await f.close();
  }
});

test('summarizeIntegrations 由数据库 GROUP BY 给出，readyForRelease 与 byStatus 同源', { skip }, async () => {
  const f = await fixture();
  try {
    const base = sha40('batch-base');
    const empty = await f.tracks.summarizeIntegrations();
    assert.deepEqual(empty, emptyIntegrationSummary());
    assert.equal(Object.keys(empty.byStatus).length, 8);
    assert.equal(empty.readyForRelease, 0);

    // 每个状态各一条 + ready_for_release 追加两条（验证它不只是「键存在」）。
    const statuses = [
      'pending', 'gating', 'merging', 'regressing', 'ready_for_release', 'released', 'failed', 'aborted',
    ] as const;
    for (const status of statuses) await insertBatch(f.pool, `batch-${status}`, status, base);
    await insertBatch(f.pool, 'batch-ready-2', 'ready_for_release', base);

    const summary = await f.tracks.summarizeIntegrations();
    assert.equal(summary.total, 9);
    for (const status of statuses) {
      assert.equal(summary.byStatus[status], status === 'ready_for_release' ? 2 : 1, status);
    }
    assert.equal(summary.readyForRelease, 2);
    assert.equal(
      summary.readyForRelease,
      summary.byStatus.ready_for_release,
      'readyForRelease 必须是 byStatus 的同源投影，不允许出现两套口径',
    );

    // 参照实现（内存计数）在未超量时必须逐键一致。
    assert.deepEqual(integrationSummaryOf(await f.tracks.listIntegrations({ limit: 100 })), summary);

    // 过滤：按状态与基线。
    const readyOnly = await f.tracks.summarizeIntegrations({ status: 'ready_for_release' });
    assert.equal(readyOnly.total, 2);
    assert.equal(readyOnly.byStatus.pending, 0);
    assert.equal((await f.tracks.summarizeIntegrations({ baseSha: sha40('nope') })).total, 0);
    await assert.rejects(
      () => f.tracks.summarizeIntegrations({ status: 'nope' as never }),
      /status 必须是/,
    );
  } finally {
    await f.close();
  }
});

// ---------------------------------------------------------------------------
// 3. 高危运维写接口的独立凭据通道
// ---------------------------------------------------------------------------

test('createOpsGuard：未配置凭据时保持既有语义，配置后 CLI/SDK 必须带匹配凭据', () => {
  const origin = 'http://127.0.0.1:8786';

  // 未配置：既有的「本机同源浏览器或 SDK 头」语义原样保留，既有回归零改动。
  const legacy = createOpsGuard({ origin, opsToken: undefined });
  assert.equal(legacy({ origin, sdkClient: undefined, opsToken: undefined }), null, '同源浏览器放行');
  assert.equal(legacy({ origin: undefined, sdkClient: 'sdk', opsToken: undefined }), null, 'SDK 路径放行');
  assert.deepEqual(
    legacy({ origin: undefined, sdkClient: undefined, opsToken: undefined }),
    { status: 403, message: '写入请求须来自本机工作台或 SDK。' },
    '既无来源又无 SDK 头必须拒绝（不伪造凭据）',
  );
  assert.equal(
    legacy({ origin: 'http://evil.example', sdkClient: 'sdk', opsToken: undefined })?.status,
    403,
    '跨源浏览器即使带 SDK 头也必须拒绝',
  );

  // 配置后：SDK 路径必须额外携带匹配凭据。
  const guarded = createOpsGuard({ origin, opsToken: 'secret-token' });
  assert.equal(guarded({ origin, sdkClient: undefined, opsToken: undefined }), null, '同源浏览器不受影响（UIG 面板）');
  assert.deepEqual(
    guarded({ origin: undefined, sdkClient: 'sdk', opsToken: undefined }),
    {
      status: 403,
      message: `高危运维操作需要 ${OPS_TOKEN_HEADER} 请求头（本机已配置 AAP_OPS_TOKEN）。`,
    },
    '仅带 x-aap-client: sdk 一律拒绝',
  );
  assert.deepEqual(
    guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'wrong' }),
    { status: 403, message: '高危运维操作的凭据不正确。' },
  );
  assert.equal(guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'secret-token' }), null);

  // 定长比对：长度差异不构成旁路（等长、不等长、超长输入都必须被拒且行为一致）。
  for (const wrong of ['secret-toke', 'secret-tokenn', 's'.repeat(4096), '']) {
    assert.equal(
      guarded({ origin: undefined, sdkClient: 'sdk', opsToken: wrong })?.status,
      403,
      `不匹配的凭据必须 403：${JSON.stringify(wrong.slice(0, 12))}`,
    );
  }
  // 前缀相同的凭据同样拒绝（不是 startsWith 判定）。
  assert.equal(guarded({ origin: undefined, sdkClient: 'sdk', opsToken: 'secret-token' + 'x' })?.status, 403);
  // 跨源浏览器在配置分支下同样拒绝。
  assert.deepEqual(
    guarded({ origin: 'http://evil.example', sdkClient: undefined, opsToken: 'secret-token' }),
    { status: 403, message: '高危运维操作不接受跨源浏览器请求。' },
  );
});

test('resolveOpsTokenFromEnv：空白串与未设置一律视为未配置', () => {
  assert.equal(resolveOpsTokenFromEnv({}), undefined);
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: '' }), undefined);
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: '   ' }), undefined, '空白不能当成一把可用的钥匙');
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: ' tok ' }), 'tok', '首尾空白被去掉');
  assert.equal(resolveOpsTokenFromEnv({ AAP_OPS_TOKEN: 'tok' }), 'tok');
});

test('HTTP：配置 opsToken 后高危写路由拒绝无凭据的 SDK，放行携带凭据的 SDK', { skip }, async () => {
  const f = await fixture();
  const opsToken = 'ops-token-for-tests';
  const port = 8795;
  const authority = `127.0.0.1:${port}`;
  try {
    const app = await createApi(f.tasks, null, {
      port, artifactDir: f.uiDir, uiDir: f.uiDir,
      uigActiveFile: join(f.uiDir, 'uig-active.json'), autoPolicy: f.policy, opsToken,
    });
    try {
      const base = { host: authority, 'content-type': 'application/json' };
      const freeze = (headers: Record<string, string>) => app.inject({
        method: 'POST', url: '/api/v1/auto-policies/freeze', headers,
        payload: JSON.stringify({ updatedBy: 'tester', reason: '回归' }),
      });

      // 1) 仅带 SDK 头：403，且**不改库**（先证明拒绝发生在写之前）。
      const naked = await freeze({ ...base, 'x-aap-client': 'sdk' });
      assert.equal(naked.statusCode, 403);
      assert.match(naked.json().message, /x-aap-ops-token/);
      assert.equal((await f.policy.readControl()).globalFreeze, false, '被拒绝的请求不得改动任何状态');

      // 2) 凭据错误：403。
      const wrong = await freeze({ ...base, 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: 'nope' });
      assert.equal(wrong.statusCode, 403);
      assert.equal((await f.policy.readControl()).globalFreeze, false);

      // 3) 凭据正确：放行并真的生效。
      const ok = await freeze({ ...base, 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: opsToken });
      assert.equal(ok.statusCode, 200, ok.body);
      assert.equal(ok.json().globalFreeze, true);
      assert.equal((await f.policy.readControl()).globalFreeze, true);

      // 4) 本机同源浏览器不带凭据仍然可用（UIG 面板兼容）。
      const browser = await app.inject({
        method: 'POST', url: '/api/v1/auto-policies/unfreeze',
        headers: { ...base, origin: `http://${authority}` },
        payload: JSON.stringify({ updatedBy: 'tester' }),
      });
      assert.equal(browser.statusCode, 200, browser.body);
      assert.equal(browser.json().globalFreeze, false);

      // 5) 其余三条高危路由同样受控：逐条用「仅 SDK 头」确认 403。
      const guardedCalls: Array<{ method: 'POST' | 'PUT'; url: string; payload: string }> = [
        {
          method: 'PUT', url: '/api/v1/auto-policies/local.jsonl-summary.v1',
          payload: JSON.stringify({
            enabled: true, minConsecutivePasses: 1, maxCostMinor: 100, updatedBy: 'tester',
          }),
        },
        {
          method: 'POST',
          url: `/api/v1/tasks/${randomUUID()}/auto-release`,
          payload: '{}',
        },
        {
          method: 'POST',
          url: '/api/v1/rsi/optimizer/proposals/proposal-1/approve',
          payload: JSON.stringify({ approver: 'tester' }),
        },
      ];
      for (const call of guardedCalls) {
        const reply = await app.inject({
          method: call.method, url: call.url,
          headers: { ...base, 'x-aap-client': 'sdk' },
          payload: call.payload,
        });
        assert.equal(reply.statusCode, 403, `${call.method} ${call.url} 必须受高危凭据守卫`);
      }
      // 只读策略面不受影响：运维排查时必须能读。
      const read = await app.inject({
        method: 'GET', url: '/api/v1/auto-policies', headers: { host: authority },
      });
      assert.equal(read.statusCode, 200);
    } finally {
      await app.close();
    }
  } finally {
    await f.close();
  }
});

test('SDK 在提供 opsToken 时自动附带高危凭据头，未提供时不发空凭据', async () => {
  const seen: Array<Record<string, string>> = [];
  const recording = (async (input: string | URL | Request, init?: RequestInit) => {
    const headers = new Headers(init?.headers);
    const snapshot: Record<string, string> = {};
    headers.forEach((value, key) => { snapshot[key] = value; });
    seen.push(snapshot);
    void input;
    return new Response(JSON.stringify({
      globalFreeze: false, updatedCount: 0, taskId: 'x', taskVersion: 1, workflow: 'w',
      allowed: false, decision: 'manual_required', reason: '', consecutivePasses: 0,
      estimatedCostMinor: 0, auditId: 'a', status: 'review',
      proposalId: 'p', proposalDigest: 'd', kind: 'k', verdict: 'accepted',
      requiresHumanApproval: true, reasons: [], approved: true, approver: 'a',
      approvedAt: null, createdAt: '',
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const withToken = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording, opsToken: ' tok ' });
  await withToken.freezeAutoPolicies('tester');
  await withToken.unfreezeAutoPolicies('tester');
  await withToken.evaluateAutoRelease('task-1');
  await withToken.approveOptimizerProposal('proposal-1', 'reviewer');
  await withToken.upsertAutoPolicy('w', {
    enabled: true, minConsecutivePasses: 1, maxCostMinor: 1, updatedBy: 'tester',
  });
  for (const [index, headers] of seen.entries()) {
    assert.equal(headers[OPS_TOKEN_HEADER], 'tok', `第 ${index + 1} 个高危请求必须带凭据（且已去空白）`);
  }

  seen.length = 0;
  const withoutToken = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording });
  await withoutToken.freezeAutoPolicies('tester');
  await withoutToken.evaluateAutoRelease('task-1');
  for (const [index, headers] of seen.entries()) {
    assert.equal(headers[OPS_TOKEN_HEADER], undefined, `第 ${index + 1} 个请求不得发送空凭据`);
    assert.equal(headers['x-aap-client'], 'sdk');
  }

  // 只读入口不携带高危凭据：凭据只在真正需要它的路由上出现。
  seen.length = 0;
  const readOnly = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording, opsToken: 'tok' });
  await readOnly.listAutoPolicies().catch(() => undefined);
  assert.equal(seen[0]?.[OPS_TOKEN_HEADER], undefined, '只读策略面不应带高危凭据');
});

// ---------------------------------------------------------------------------
// 4. TCB：拆出去的路由目录同样受保护
// ---------------------------------------------------------------------------

test('TCB 红线覆盖 src/server/routes/ 整个目录前缀', () => {
  // 目录前缀本身与其中任何一个文件都必须命中——漏登记就等于给候选留了「把代码挪进
  // routes/ 就能绕过 TCB」的后门。
  assert.equal(isTcbProtected('src/server/routes/'), true);
  for (const file of [
    'src/server/routes/auth.ts',
    'src/server/routes/auto-policy.ts',
    'src/server/routes/contracts.ts',
    'src/server/routes/dev-tracks.ts',
    'src/server/routes/optimizer.ts',
    'src/server/routes/projections.ts',
    'src/server/routes/runtime.ts',
    'src/server/routes/shared.ts',
    'src/server/routes/tasks.ts',
    'src/server/routes/workers.ts',
    'src/server/routes/some-future-domain.ts',
  ]) {
    assert.equal(isTcbProtected(file), true, `${file} 必须受 TCB 保护`);
    assert.equal(isTcbProtected(file.toUpperCase()), true, `${file} 的大小写变体同样命中`);
    assert.equal(isTcbProtected(`./${file}`), true, `${file} 的 ./ 前缀同样命中`);
  }
  // fail-closed 不等于「什么都拦」：相邻但不同的目录仍可正常受理。
  assert.equal(isTcbProtected('src/server/observability.ts'), false);
  assert.equal(isTcbProtected('src/server/routes-extra/x.ts'), false);
});

test('TCB 红线覆盖 Wave 2B 拆出的 tap-parser.ts（合并准入判据）', () => {
  // 拆出 `integration.ts` 的 TAP 判据纯模块同样在信任边界上：放宽解析规则
  // （漏认 `not ok`、忽略 skip/TODO、少算计数）就能让全量回归假绿通过合流准入。
  // 与 `integration.ts` 同等钉死，大小写变体与 `./` 前缀也一并命中。
  for (const file of ['src/orchestration/tap-parser.ts']) {
    assert.equal(isTcbProtected(file), true, `${file} 必须受 TCB 保护`);
    assert.equal(isTcbProtected(file.toUpperCase()), true, `${file} 的大小写变体同样命中`);
    assert.equal(isTcbProtected(`./${file}`), true, `${file} 的 ./ 前缀同样命中`);
  }
  // 相邻但不同的源码仍可正常受理。
  assert.equal(isTcbProtected('src/orchestration/tap-parser-extra.ts'), false);
  assert.equal(isTcbProtected('src/orchestration/tap-parse.ts'), false);
});

// ---------------------------------------------------------------------------
// 5. 优化器治理路由接线：tracks 透传 Wave 1B 字段 + 提案列表/落库/人工批准
//
// 用**独立的 schema 与端口**起一份 app，是因为这几条路由要跑真实 017 治理表；
// 与上面的汇总用例共用 fixture 会让工作流注册表与提案行互相干扰。
// ---------------------------------------------------------------------------

/** 一份结构合法、必须人工审批的元提案（跨轨权重）。 */
function weightProposal(proposalId: string): Record<string, unknown> {
  return {
    proposalId,
    targetTrack: 'general',
    kind: 'adjust_track_weight',
    changes: { weights: { general: 2 } },
    rationale: 'general 轨配额充裕，提高权重以推进更多候选。',
    evidenceDigest: 'c'.repeat(64),
  };
}

test('优化器路由：tracks 透传 evaluationSupported 与 scheduleRounds，提案治理全链路可用', { skip }, async () => {
  const f = await fixture();
  const port = 8796;
  const authority = `127.0.0.1:${port}`;
  const opsToken = 'ops-for-optimizer';
  try {
    const app = await createApi(f.tasks, null, {
      port, artifactDir: f.uiDir, uiDir: f.uiDir,
      uigActiveFile: join(f.uiDir, 'uig-active.json'),
      optimizerPool: f.pool, opsToken,
    });
    try {
      const read = { host: authority };

      // 1) tracks：Wave 1B 的两个新字段必须出现在 HTTP 投影里。
      const tracksReply = await app.inject({
        method: 'GET', url: '/api/v1/rsi/optimizer/tracks', headers: read,
      });
      assert.equal(tracksReply.statusCode, 200, tracksReply.body);
      const tracks = tracksReply.json() as {
        tracks: Array<{ track: string; evaluationSupported: boolean }>;
        scheduleRounds: Record<string, unknown>;
        allocation: { schema: string };
      };
      assert.deepEqual(tracks.tracks.map(track => track.track),
        ['general', 'repo-aap', 'uig', 'business']);
      // evaluationSupported 必须与能力表一致：只有具备自动盲测沙箱的轨道为真。
      assert.equal(tracks.tracks.find(track => track.track === 'repo-aap')?.evaluationSupported, true);
      assert.equal(tracks.tracks.find(track => track.track === 'business')?.evaluationSupported, false);
      // 四轨的 scheduleRounds 键必须全部出现（缺表时值为 null，而不是缺键）。
      assert.deepEqual(Object.keys(tracks.scheduleRounds).sort(),
        ['business', 'general', 'repo-aap', 'uig']);
      assert.equal(tracks.allocation.schema, 'multi-track-allocation-v1');

      // 2) 无副作用审计保持原语义：不落库。
      const proposal = weightProposal('proposal-http-1');
      const audit = await app.inject({
        method: 'POST', url: '/api/v1/rsi/optimizer/audit-proposal',
        headers: { ...read, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(proposal),
      });
      assert.equal(audit.statusCode, 200);
      assert.equal(audit.json().approved, true);
      assert.equal(
        (await f.pool.query<{ c: number }>('SELECT count(*)::int AS c FROM optimizer_proposals')).rows[0]!.c,
        0,
        'audit-proposal 绝不落库（既有语义）',
      );

      // 3) 落库：幂等（同载荷重复登记返回同一条，不新增）。
      const record = (body: unknown) => app.inject({
        method: 'POST', url: '/api/v1/rsi/optimizer/proposals',
        headers: { ...read, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
        payload: JSON.stringify(body),
      });
      const first = await record(proposal);
      assert.equal(first.statusCode, 201, first.body);
      const stored = first.json() as {
        proposalId: string; requiresHumanApproval: boolean; approved: boolean;
      };
      assert.equal(stored.proposalId, 'proposal-http-1');
      assert.equal(stored.requiresHumanApproval, true, '跨轨权重重配必须人工确认');
      assert.equal(stored.approved, false, '落库不等于批准');
      const again = await record(proposal);
      assert.equal(again.statusCode, 201);
      assert.equal(
        (await f.pool.query<{ c: number }>('SELECT count(*)::int AS c FROM optimizer_proposals')).rows[0]!.c,
        1,
        '同载荷重复登记不得产生第二条',
      );

      // 4) 列表：按登记时间倒序；越界 limit 在边界被拒（不让它变成仓储的普通 Error → 500）。
      const list = await app.inject({
        method: 'GET', url: '/api/v1/rsi/optimizer/proposals', headers: read,
      });
      assert.equal(list.statusCode, 200);
      assert.deepEqual(
        (list.json() as { proposals: Array<{ proposalId: string }> }).proposals.map(item => item.proposalId),
        ['proposal-http-1'],
      );
      const overLimit = await app.inject({
        method: 'GET', url: '/api/v1/rsi/optimizer/proposals?limit=501', headers: read,
      });
      assert.equal(overLimit.statusCode, 400);

      // 5) 批准：受高危凭据守卫；带凭据后落库生效。
      const approve = (headers: Record<string, string>, proposalId = 'proposal-http-1') => app.inject({
        method: 'POST', url: `/api/v1/rsi/optimizer/proposals/${proposalId}/approve`,
        headers: { ...read, 'content-type': 'application/json', ...headers },
        payload: JSON.stringify({ approver: 'reviewer' }),
      });
      assert.equal((await approve({ 'x-aap-client': 'sdk' })).statusCode, 403, '无凭据必须拒绝');
      const approved = await approve({ 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: opsToken });
      assert.equal(approved.statusCode, 200, approved.body);
      const approvedView = approved.json() as { approved: boolean; approver: string | null };
      assert.equal(approvedView.approved, true);
      assert.equal(approvedView.approver, 'reviewer');

      // 6) 被审计拒绝的提案不能靠「批准」翻案：先落一份，再尝试批准。
      const rejectedProposal = {
        ...weightProposal('proposal-http-2'),
        changes: { files: ['src/rsi/policy.ts'] },
      };
      const recordedRejected = await record(rejectedProposal);
      assert.equal(recordedRejected.statusCode, 201);
      assert.equal((recordedRejected.json() as { verdict: string }).verdict, 'rejected');
      const cannotApprove = await approve(
        { 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: opsToken },
        'proposal-http-2',
      );
      assert.equal(cannotApprove.statusCode, 409, cannotApprove.body);
      assert.match(cannotApprove.json().message, /不能通过人工批准翻案/);

      // 7) 不存在的提案：409（请求合法，是当前状态不允许），不是 500。
      const missing = await approve(
        { 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: opsToken },
        'no-such-proposal',
      );
      assert.equal(missing.statusCode, 409);
      assert.match(missing.json().message, /不存在/);
    } finally {
      await app.close();
    }
  } finally {
    await f.close();
  }
});

test('未装配 optimizerPool 时优化器治理路由整组 503（不返回空列表冒充「没有提案」）', { skip }, async () => {
  const f = await fixture();
  const port = 8797;
  const authority = `127.0.0.1:${port}`;
  try {
    const app = await createApi(f.tasks, null, {
      port, artifactDir: f.uiDir, uiDir: f.uiDir,
      uigActiveFile: join(f.uiDir, 'uig-active.json'),
    });
    try {
      const calls: Array<{ method: 'GET' | 'POST'; url: string; payload?: string }> = [
        { method: 'GET', url: '/api/v1/rsi/optimizer/tracks' },
        { method: 'GET', url: '/api/v1/rsi/optimizer/proposals' },
        { method: 'POST', url: '/api/v1/rsi/optimizer/proposals', payload: '{"proposalId":"x"}' },
      ];
      for (const call of calls) {
        const reply = await app.inject({
          method: call.method, url: call.url,
          headers: { host: authority, 'content-type': 'application/json', 'x-aap-client': 'sdk' },
          ...(call.payload === undefined ? {} : { payload: call.payload }),
        });
        assert.equal(reply.statusCode, 503, `${call.method} ${call.url} 必须 503`);
        assert.match(reply.json().message, /未装配/);
      }
    } finally {
      await app.close();
    }
  } finally {
    await f.close();
  }
});
