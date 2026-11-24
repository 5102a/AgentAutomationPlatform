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
import { isTcbProtected } from '../src/rsi/policy.ts';

/**
 * M7 Wave 2A：后端收敛与安全加固回归。
 */

const url = process.env.AAP_TEST_DATABASE_URL;
const skip = !url && 'Set AAP_TEST_DATABASE_URL to a disposable PostgreSQL database';

interface Fixture {
  readonly schema: string;
  readonly admin: pg.Pool;
  readonly pool: pg.Pool;
  readonly tasks: PgTasks;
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
// 1. 高危运维写接口的独立凭据通道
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
      uigActiveFile: join(f.uiDir, 'uig-active.json'), optimizerPool: f.pool, opsToken,
    });
    try {
      const base = { host: authority, 'content-type': 'application/json' };
      const approve = (headers: Record<string, string>) => app.inject({
        method: 'POST', url: '/api/v1/rsi/optimizer/proposals/proposal-missing/approve', headers,
        payload: JSON.stringify({ approver: 'tester' }),
      });

      // 1) 仅带 SDK 头：403。
      const naked = await approve({ ...base, 'x-aap-client': 'sdk' });
      assert.equal(naked.statusCode, 403);
      assert.match(naked.json().message, /x-aap-ops-token/);

      // 2) 凭据错误：403。
      const wrong = await approve({ ...base, 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: 'nope' });
      assert.equal(wrong.statusCode, 403);

      // 3) 凭据正确：穿过守卫进入路由层（提案不存在返回 404 而非 403）。
      const ok = await approve({ ...base, 'x-aap-client': 'sdk', [OPS_TOKEN_HEADER]: opsToken });
      assert.equal(ok.statusCode, 404, ok.body);

      // 4) 本机同源浏览器不带凭据仍然穿过守卫。
      const browser = await approve({ ...base, origin: `http://${authority}` });
      assert.equal(browser.statusCode, 404, browser.body);

      // 5) 只读面不受影响：运维排查时必须能读。
      const read = await app.inject({
        method: 'GET', url: '/api/v1/rsi/optimizer/proposals', headers: { host: authority },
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
      proposalId: 'p', proposalDigest: 'd', kind: 'k', verdict: 'accepted',
      requiresHumanApproval: true, reasons: [], approved: true, approver: 'a',
      approvedAt: null, createdAt: '', proposals: [],
    }), { status: 200, headers: { 'content-type': 'application/json' } });
  }) as typeof fetch;

  const withToken = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording, opsToken: ' tok ' });
  await withToken.approveOptimizerProposal('proposal-1', 'reviewer');
  for (const [index, headers] of seen.entries()) {
    assert.equal(headers[OPS_TOKEN_HEADER], 'tok', `第 ${index + 1} 个高危请求必须带凭据（且已去空白）`);
  }

  seen.length = 0;
  const withoutToken = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording });
  await withoutToken.approveOptimizerProposal('proposal-1', 'reviewer');
  for (const [index, headers] of seen.entries()) {
    assert.equal(headers[OPS_TOKEN_HEADER], undefined, `第 ${index + 1} 个请求不得发送空凭据`);
    assert.equal(headers['x-aap-client'], 'sdk');
  }

  // 只读入口不携带高危凭据：凭据只在真正需要它的路由上出现。
  seen.length = 0;
  const readOnly = createClient({ baseUrl: 'http://127.0.0.1:1', fetch: recording, opsToken: 'tok' });
  await readOnly.listOptimizerProposals().catch(() => undefined);
  assert.equal(seen[0]?.[OPS_TOKEN_HEADER], undefined, '只读面不应带高危凭据');
});

// ---------------------------------------------------------------------------
// 2. TCB：拆出去的路由目录同样受保护
// ---------------------------------------------------------------------------

test('TCB 红线覆盖 src/server/routes/ 整个目录前缀', () => {
  // 目录前缀本身与其中任何一个文件都必须命中——漏登记就等于给候选留了「把代码挪进
  // routes/ 就能绕过 TCB」的后门。
  assert.equal(isTcbProtected('src/server/routes/'), true);
  for (const file of [
    'src/server/routes/auth.ts',
    'src/server/routes/contracts.ts',
    'src/server/routes/optimizer.ts',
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
