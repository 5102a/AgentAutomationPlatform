import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ApiError, createClient, type TaskEvent } from '@aap/sdk';
import {
  flagEnum,
  flagNonNegativeInt,
  flagProvided,
  parseArgv,
  readJsonObjectFlag,
  requireEnumFlag,
} from '../src/cli/args.ts';
import { EXIT_API_CLIENT, EXIT_API_SERVER, EXIT_NETWORK, EXIT_OK, EXIT_USAGE, renderTable } from '../src/cli/format.ts';
import { resolveApiUrl, runCli } from '../src/cli/index.ts';
import { createDefaultLauncherRunner } from '../src/cli/launcher.ts';

function capture() {
  let out = '';
  let err = '';
  return {
    stdout: { write(chunk: string) { out += chunk; } },
    stderr: { write(chunk: string) { err += chunk; } },
    get out() { return out; },
    get err() { return err; },
  };
}

test('CLI 架构分层红线：业务与控制面命令只经 @aap/sdk，不直连服务端/数据库/fetch', () => {
  const files = [
    'src/cli/commands/system.ts',
    'src/cli/commands/tasks.ts',
    'src/cli/commands/decisions.ts',
    'src/cli/commands/runtime.ts',
    'src/cli/commands/rsi.ts',
  ];
  for (const file of files) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"][^'"]*\/(?:postgres|server)\//, `${file} 不得导入服务端或数据库实现`);
    assert.doesNotMatch(src, /\bfetch\s*\(/, `${file} 不得直接构造 HTTP 请求，必须经 @aap/sdk`);
  }
});

test('parseArgv：正确区分位置参数、键值选项、重复选项与布尔标志', () => {
  const parsed = parseArgv([
    'integration', 'create',
    '--batch-key', 'b1',
    '--track', 't1',
    '--track=t2',
    '--json',
    'extra-pos',
  ]);
  assert.deepEqual(parsed.positionals, ['integration', 'create', 'extra-pos']);
  assert.equal(parsed.flags['batch-key'], 'b1');
  assert.deepEqual(parsed.flags.track, ['t1', 't2']);
  assert.equal(parsed.flags.json, true);
});

test('readJsonObjectFlag：支持内联 JSON 与 stdin 读取，拒绝非对象与同时传参', async () => {
  const parsedInline = parseArgv(['--input', '{"lines":["a"]}']);
  assert.deepEqual(await readJsonObjectFlag(parsedInline, 'input', { required: true }), { lines: ['a'] });

  const parsedStdin = parseArgv(['--input-file', '-']);
  assert.deepEqual(
    await readJsonObjectFlag(parsedStdin, 'input', { required: true, stdin: async () => '{"ok":true}' }),
    { ok: true },
  );

  const parsedBad = parseArgv(['--input', '[1,2,3]']);
  await assert.rejects(() => readJsonObjectFlag(parsedBad, 'input', { required: true }), /必须是 JSON 对象/);
});

test('flagNonNegativeInt：缺省返回 undefined、接受 0 与上界、拒绝负数/小数/越界/空值/非数字', () => {
  // 1. 未提供 → undefined；required 时才报错
  const empty = parseArgv([]);
  assert.equal(flagNonNegativeInt(empty, 'limit'), undefined);
  assert.throws(() => flagNonNegativeInt(empty, 'limit', { required: true }), /缺少必需选项 --limit/);

  // 2. 合法值：0 是合法非负整数，上界含端点
  assert.equal(flagNonNegativeInt(parseArgv(['--limit', '0']), 'limit'), 0);
  assert.equal(flagNonNegativeInt(parseArgv(['--limit=200']), 'limit', { max: 200 }), 200);
  assert.equal(flagNonNegativeInt(parseArgv(['--n', ' 7 ']), 'n', { min: 1 }), 7);

  // 3. 非法值：负数、小数、越界、空串、非数字、超出安全整数范围
  assert.throws(() => flagNonNegativeInt(parseArgv(['--limit', '-1']), 'limit'), /需要 ≥ 0 的整数/);
  assert.throws(() => flagNonNegativeInt(parseArgv(['--limit', '1.5']), 'limit'), /需要 ≥ 0 的整数/);
  assert.throws(
    () => flagNonNegativeInt(parseArgv(['--limit', '201']), 'limit', { max: 200 }),
    /需要 0\.\.200 的整数，收到：201/,
  );
  assert.throws(() => flagNonNegativeInt(parseArgv(['--limit=']), 'limit'), /收到空值/);
  assert.throws(() => flagNonNegativeInt(parseArgv(['--limit', 'abc']), 'limit'), /需要 ≥ 0 的整数/);
  assert.throws(() => flagNonNegativeInt(parseArgv(['--n', '9007199254740992']), 'n'), /需要 ≥ 0 的整数/);

  // 4. 下界收紧为 1 后，0 也必须拒绝（reap/audit 这类「至少 1」的场景）
  assert.throws(
    () => flagNonNegativeInt(parseArgv(['--limit', '0']), 'limit', { min: 1 }),
    /需要 ≥ 1 的整数，收到：0/,
  );

  // 5. 取值型标志后面没有给值（`--limit --json`）不得静默退化成「未提供」
  assert.throws(
    () => flagNonNegativeInt(parseArgv(['--limit', '--json']), 'limit'),
    /参数 --limit 缺少取值（需要 ≥ 0 的整数）/,
  );
});

test('flagEnum / requireEnumFlag：可选枚举缺省放行、越界即用法错误、缺参不当成空值', () => {
  const allowed = ['pending', 'all'] as const;

  // 缺省 → undefined（可选） / 抛错（必需），且错误里列出全部候选值
  assert.equal(flagEnum(parseArgv([]), 'status', allowed), undefined);
  assert.throws(() => requireEnumFlag(parseArgv([]), 'status', allowed), /缺少必需选项 --status，可选值：pending 或 all/);

  // 合法值原样收窄返回；首尾空白容忍
  assert.equal(flagEnum(parseArgv(['--status', 'all']), 'status', allowed), 'all');
  assert.equal(requireEnumFlag(parseArgv(['--status= pending ']), 'status', allowed), 'pending');

  // 越界值：报错并带上收到的值；提示语放在候选值之后
  assert.throws(
    () => flagEnum(parseArgv(['--status', 'bogus']), 'status', allowed),
    /--status 必须是 pending 或 all，收到：bogus/,
  );
  assert.throws(
    () => requireEnumFlag(parseArgv(['--decision', 'maybe']), 'decision', ['approved'] as const, '终态不可回退'),
    /--decision 必须是 approved（终态不可回退），收到：maybe/,
  );

  // 单值白名单不会渲染出多余分隔符
  assert.throws(
    () => requireEnumFlag(parseArgv([]), 'decision', ['approved'] as const),
    /可选值：approved。/,
  );

  // 取值型标志后面紧跟另一个标志（`--status --json`）不得静默退化成「未提供」
  assert.throws(
    () => flagEnum(parseArgv(['--status', '--json']), 'status', allowed),
    /参数 --status 缺少取值（需要 pending 或 all 之一）/,
  );
});

test('flagProvided：区分「未给出」与「给出但值为 false」，不解析取值', () => {
  assert.equal(flagProvided(parseArgv([]), 'enabled'), false);
  assert.equal(flagProvided(parseArgv(['--enabled']), 'enabled'), true);
  assert.equal(flagProvided(parseArgv(['--enabled=false']), 'enabled'), true);
  assert.equal(flagProvided(parseArgv(['--no-require-clean']), 'no-require-clean'), true);
  assert.equal(flagProvided(parseArgv(['--require-clean']), 'no-require-clean'), false);
});

test('resolveApiUrl：按 --api > AAP_API_URL > AAP_PORT 优先级解析并拦截 localhost', () => {
  assert.equal(resolveApiUrl('http://127.0.0.1:9999/', { AAP_API_URL: 'http://127.0.0.1:1111' }), 'http://127.0.0.1:9999');
  assert.equal(resolveApiUrl(undefined, { AAP_API_URL: 'http://127.0.0.1:8888/' }), 'http://127.0.0.1:8888');
  assert.equal(resolveApiUrl(undefined, { AAP_PORT: '8790' }), 'http://127.0.0.1:8790');
  assert.equal(resolveApiUrl(undefined, {}), 'http://127.0.0.1:8786');
  assert.throws(() => resolveApiUrl('http://localhost:8786', {}), /127\.0\.0\.1/);
});

test('SDK 路由覆盖一致性守卫：服务端全部 /api/v1 路由均在 @aap/sdk 有对应入口', () => {
  const sdkSrc = readFileSync(new URL('../packages/sdk/src/index.ts', import.meta.url), 'utf8');
  const routeFiles = [
    'src/server/http.ts',
    'src/server/routes/runtime.ts',
    'src/server/routes/tasks.ts',
    'src/server/routes/workers.ts',
    'src/server/routes/optimizer.ts',
  ];
  const routes = new Set<string>();
  for (const file of routeFiles) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(/\$\{prefix\}(\/[a-zA-Z0-9_:\/-]+)/g)) {
      routes.add(match[1]!);
    }
  }
  assert.ok(routes.size >= 22, `应发现至少 22 条 /api/v1 路由，实际 ${routes.size}`);
  // 校验每条路由的静态关键段在 SDK 中均有体现（动态参数 :id / :workflow / :version / :contextId 映射为拼接段）
  for (const route of routes) {
    const staticSegments = route
      .split('/')
      .filter(seg => seg.length > 0 && !seg.startsWith(':'));
    for (const seg of staticSegments) {
      assert.ok(
        sdkSrc.includes(`/${seg}`) || sdkSrc.includes(`'${seg}'`),
        `服务端路由 /api/v1${route} 的关键段 "${seg}" 未在 packages/sdk/src/index.ts 中找到对应调用`,
      );
    }
  }
});

test('runCli：--help 与无参数均返回 0 并打印帮助', async () => {
  const io = capture();
  const code = await runCli(['--help'], io);
  assert.equal(code, EXIT_OK);
  assert.match(io.out, /AAP CLI/);
  assert.match(io.out, /@aap\/sdk/);
});

test('runCli：通过注入 fetch 走完整 @aap/sdk 链路（health / workflow / task / rsi ops-token / watch）', async () => {
  const seenHeaders: Array<{ url: string; method: string; opsToken: string | null }> = [];
  const sseBody = [
    'retry: 1000',
    ': connected',
    '',
    'id: 1',
    `data: ${JSON.stringify({ seq: 1, kind: 'step.completed', version: 1, data: { key: 'parse' }, at: '2026-11-24T00:00:00.000Z' } satisfies TaskEvent)}`,
    '',
    'id: 2',
    `data: ${JSON.stringify({ seq: 2, kind: 'task.review', version: 1, data: {}, at: '2026-11-24T00:00:01.000Z' } satisfies TaskEvent)}`,
    '',
  ].join('\n');

  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const headers = new Headers(init?.headers);
    seenHeaders.push({ url, method: init?.method ?? 'GET', opsToken: headers.get('x-aap-ops-token') });
    const parsed = new URL(url);
    const path = parsed.pathname;

    if (path === '/api/v1/health') {
      return Response.json({ ok: true, release: 'a'.repeat(40) });
    }
    if (path === '/api/v1/workflows') {
      return Response.json([{ id: 'local.jsonl-summary.v1', title: '本地 JSON 行汇总', inputSchema: { type: 'object' } }]);
    }
    if (path === '/api/v1/tasks' && init?.method === 'POST') {
      return Response.json({ id: '11111111-1111-4111-8111-111111111111' }, { status: 201 });
    }
    if (path === '/api/v1/rsi/optimizer/proposals/prop-1/approve' && init?.method === 'POST') {
      return Response.json({
        proposalId: 'prop-1', proposalDigest: 'd'.repeat(64), kind: 'prompt', verdict: 'accepted',
        requiresHumanApproval: true, reasons: [], approved: true, approver: 'tester',
        approvedAt: '2026-11-24T00:00:00.000Z', createdAt: '2026-11-24T00:00:00.000Z',
      });
    }
    if (path === '/api/v1/tasks/11111111-1111-4111-8111-111111111111/events') {
      const stream = new ReadableStream({
        start(controller) {
          controller.enqueue(new TextEncoder().encode(sseBody));
          controller.close();
        },
      });
      return new Response(stream, {
        status: 200,
        headers: { 'content-type': 'text/event-stream; charset=utf-8' },
      });
    }
    if (path === '/api/v1/workers') {
      return Response.json({ message: '未装配' }, { status: 503 });
    }
    return Response.json({ message: '未找到' }, { status: 404 });
  };

  // 1. health --json
  const io1 = capture();
  assert.equal(await runCli(['health', '--json'], { ...io1, fetch: mockFetch }), EXIT_OK);
  assert.deepEqual(JSON.parse(io1.out), { ok: true, release: 'a'.repeat(40) });

  // 2. workflow show
  const io2 = capture();
  assert.equal(await runCli(['workflow', 'show', 'local.jsonl-summary.v1', '--json'], { ...io2, fetch: mockFetch }), EXIT_OK);
  assert.equal(JSON.parse(io2.out).id, 'local.jsonl-summary.v1');

  // 3. task submit
  const io3 = capture();
  assert.equal(
    await runCli([
      'task', 'submit',
      '--workflow', 'local.jsonl-summary.v1',
      '--title', 'CLI 派单',
      '--input', '{"lines":["{}"]}',
      '--json',
    ], { ...io3, fetch: mockFetch }),
    EXIT_OK,
  );
  assert.equal(JSON.parse(io3.out).id, '11111111-1111-4111-8111-111111111111');

  // 4. rsi approve-proposal 必须透传 --ops-token 到 x-aap-ops-token
  const io4 = capture();
  assert.equal(
    await runCli(['rsi', 'approve-proposal', 'prop-1', '--by', 'tester', '--ops-token', 'secret-ops-1', '--json'], { ...io4, fetch: mockFetch }),
    EXIT_OK,
  );
  const approveReq = seenHeaders.find(item => item.url.endsWith('/api/v1/rsi/optimizer/proposals/prop-1/approve'));
  assert.equal(approveReq?.opsToken, 'secret-ops-1');

  // 5. task watch --until-terminal --no-reconnect --json（走 SDK watchTaskEvents）
  const io6 = capture();
  assert.equal(
    await runCli([
      'task', 'watch', '11111111-1111-4111-8111-111111111111',
      '--no-reconnect', '--until-terminal', '--json',
    ], { ...io6, fetch: mockFetch }),
    EXIT_OK,
  );
  const events = io6.out.trim().split('\n').map(line => JSON.parse(line) as TaskEvent);
  assert.equal(events.length, 2);
  assert.equal(events[1]!.kind, 'task.review');

  // 6. 503 返回 EXIT_API_SERVER (4)
  const io7 = capture();
  assert.equal(await runCli(['worker', 'list', '--json'], { ...io7, fetch: mockFetch }), EXIT_API_SERVER);
  assert.equal(JSON.parse(io7.err).status, 503);
});

test('runCli：错误退出码映射（用法 2 / 4xx 3 / 网络 5）与 service/release 隐藏启动器委托', async () => {
  const ioUsage = capture();
  assert.equal(await runCli(['unknown-cmd'], ioUsage), EXIT_USAGE);

  const client409 = createClient({
    baseUrl: 'http://127.0.0.1:8786',
    fetch: async () => Response.json({ message: '版本冲突' }, { status: 409 }),
  });
  const io409 = capture();
  assert.equal(await runCli(['health', '--json'], { ...io409, client: client409 }), EXIT_API_CLIENT);
  assert.equal(JSON.parse(io409.err).status, 409);

  const clientNet = createClient({
    baseUrl: 'http://127.0.0.1:1',
    fetch: async () => {
      const err = new Error('fetch failed') as Error & { cause?: { code: string } };
      err.cause = { code: 'ECONNREFUSED' };
      throw err;
    },
  });
  const ioNet = capture();
  assert.equal(await runCli(['health', '--json'], { ...ioNet, client: clientNet }), EXIT_NETWORK);
  assert.equal(JSON.parse(ioNet.err).kind, 'network_error');

  // 本机 service/release 命令转发给 runLauncher，不夹带 --json 全局标志
  const calls: Array<readonly string[]> = [];
  const ioOps = capture();
  const code = await runCli(['release', 'verify', '--sha', 'a'.repeat(40), '--json'], {
    ...ioOps,
    runLauncher: async args => {
      calls.push(args);
      return { exitCode: 0, stdout: '{"verified":"ok"}\n', stderr: '' };
    },
  });
  assert.equal(code, EXIT_OK);
  assert.deepEqual(calls, [['release', 'verify', '--sha', 'a'.repeat(40)]]);
  assert.equal(JSON.parse(ioOps.out).ok, true);
  assert.equal(ApiError.name, 'ApiError');
});

test('runCli：覆盖全部控制面命令域（status DAG / --watch / inbox / approval / context / rsi）', async () => {
  const sampleTaskId = '11111111-1111-4111-8111-111111111111';
  const sampleTask = {
    id: sampleTaskId,
    title: '状态观测任务',
    workflow: 'local.jsonl-summary.v1',
    status: 'running',
    version: 1,
    input: {},
    updatedAt: '2026-11-24T00:00:00.000Z',
  };
  const sampleSteps = [
    { id: 's1', key: 'parse', status: 'done', version: 1, attempt: 1, output: null, error: null, upstreamIds: [] },
    { id: 's2', key: 'summarize', status: 'running', version: 1, attempt: 1, output: null, error: null, upstreamIds: ['s1'] },
  ];
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const { pathname } = new URL(url);
    if (pathname === '/api/v1/health') return Response.json({ ok: true, release: null });
    if (pathname === '/api/v1/version') return Response.json({ release: null, uig: null });
    if (pathname === '/api/v1/observability') {
      return Response.json({
        generatedAt: '2026-11-24T00:00:00.000Z',
        tasks: { total: 1, byStatus: { queued: 0, running: 1, review: 0, delivered: 0, rejected: 0, failed: 0 } },
        roadmap: [],
        activePhase: null,
        workOrders: [],
        latestFailure: null,
      });
    }
    if (pathname === '/api/v1/inbox') {
      return Response.json({ generatedAt: '2026-11-24T00:00:00.000Z', pendingApprovals: [], pendingReviews: [], totalPending: 0 });
    }
    if (pathname === '/api/v1/tasks') return Response.json([sampleTask]);
    if (pathname === `/api/v1/tasks/${sampleTaskId}`) {
      return Response.json({ task: sampleTask, steps: sampleSteps, delivery: null, cursor: 0, events: [] });
    }
    if (pathname === `/api/v1/tasks/${sampleTaskId}/tree`) {
      return Response.json({
        task: sampleTask,
        root: { task: sampleTask, delivery: null, steps: sampleSteps, dependencies: [], delegation: null, children: [] },
        dependencies: [],
        delegations: [],
        children: [],
        totalTasks: 1,
        maxDepth: 0,
      });
    }
    if (pathname === '/api/v1/approvals') return Response.json([]);
    if (pathname === '/api/v1/rsi/optimizer/tracks') {
      return Response.json({
        tracks: [],
        scheduleRounds: {},
        allocation: { schema: 'v1', selectedTrack: null, reason: 'all_tracks_halted', trackStates: [], stopAfterConsecutiveRejections: 3, round: 1, digest: 'abc' },
      });
    }
    if (pathname === '/api/v1/contexts' && init?.method === 'POST') {
      return Response.json({
        id: 'ctx-1', scope: 'project', scopeId: 'p1', projectId: 'p1', key: 'k1', version: 1,
        authorTaskId: null, payload: { a: 1 }, visibility: 'project_shared', createdAt: '2026-11-24T00:00:00.000Z',
      }, { status: 201 });
    }
    return Response.json({ message: `unmocked ${pathname}` }, { status: 404 });
  };

  for (const argv of [
    ['status'],
    ['status', sampleTaskId],
    ['status', '--watch', '--interval', '200', '--max-ticks', '1'],
    ['inbox'],
    ['approval', 'list', '--status', 'pending'],
    ['rsi', 'tracks'],
    ['context', 'write', '--scope', 'project', '--scope-id', 'p1', '--project', 'p1', '--key', 'k1', '--payload', '{"a":1}'],
  ]) {
    const io = capture();
    const code = await runCli(argv, { ...io, fetch: mockFetch });
    assert.equal(code, EXIT_OK, `命令 ${argv.join(' ')} 失败：${io.err}`);
    assert.ok(io.out.length > 0);
    if (argv[0] === 'status') {
      if (argv[1] === sampleTaskId) {
        assert.match(io.out, /parse \[✓\] ──▶ summarize \[●\]/);
      } else {
        assert.match(io.out, /local\.jsonl-summary\.v1\n    └─ 11111111 状态观测任务    ✓ parse  ● summarize/);
      }
    }
  }

  let reads = 0;
  let failAt = 1;
  const unstableFetch: typeof fetch = (input, init) => {
    if (new URL(String(input)).pathname === '/api/v1/observability' && ++reads === failAt) {
      return Promise.resolve(Response.json({ message: '状态观测查询失败' }, { status: 503 }));
    }
    return mockFetch(input, init);
  };
  const failed = capture();
  assert.equal(await runCli(['status', '--watch', '--json', '--max-ticks', '1'], { ...failed, fetch: unstableFetch }), EXIT_API_SERVER);
  assert.equal(failed.out, '');
  assert.match(failed.err, /状态观测查询失败/);

  reads = 0;
  failAt = 2;
  const recovering = capture();
  assert.equal(await runCli(['status', '--watch', '--json', '--interval', '200', '--max-ticks', '3'], {
    ...recovering, fetch: unstableFetch,
  }), EXIT_OK);
  const [first, stale, recovered] = recovering.out.trim().split('\n').map(line => JSON.parse(line));
  assert.equal(first.entries.length, 1);
  assert.deepEqual(stale, { ...first, error: '状态观测查询失败' });
  assert.equal(recovered.entries[0].task.id, sampleTaskId);
  assert.equal(recovered.error, undefined);
});

test('runCli：枚举/非负整数边界在进程内挡成 exit 2，且不发任何 HTTP 请求', async () => {
  let requests = 0;
  const countingFetch: typeof fetch = async () => {
    requests += 1;
    return Response.json({ message: '不应被调用' }, { status: 500 });
  };

  // 每条命令都必须因入参非法而失败，且 stderr 是 usage_error（不是 sdk 透传的 4xx）
  const cases: ReadonlyArray<readonly string[]> = [
    // status 整数边界
    ['status', '--limit', '0'],
    ['status', '--limit', '51'],
    ['status', '--interval', '100'],
    // approval / context 枚举
    ['approval', 'list', '--status', 'bogus'],
    ['approval', 'decide', '11111111-1111-4111-8111-111111111111', '--decision', 'maybe'],
    ['approval', 'decide', '11111111-1111-4111-8111-111111111111'],
    ['context', 'list', '11111111-1111-4111-8111-111111111111', '--project', 'p1', '--scope', 'everything'],
    ['context', 'write', '--scope', 'project', '--scope-id', 'p1', '--project', 'p1', '--key', 'k1',
      '--payload', '{"a":1}', '--visibility', 'public'],
    // worker 整数边界
    ['worker', 'list', '--stale-ms', '0'],
    ['worker', 'reap', '--stale-ms', '-5'],
    // rsi
    ['rsi', 'proposals', '--limit', '501'],
    ['rsi', 'proposals', '--limit', '0'],
  ];

  for (const argv of cases) {
    const io = capture();
    const code = await runCli([...argv, '--json'], { ...io, fetch: countingFetch });
    assert.equal(code, EXIT_USAGE, `命令 ${argv.join(' ')} 应以 exit 2 拒绝，实际 ${code}：${io.err}`);
    assert.equal(JSON.parse(io.err).kind, 'usage_error', `命令 ${argv.join(' ')} 的 stderr 必须是 usage_error`);
  }
  assert.equal(requests, 0, '入参非法时不得发出任何 HTTP 请求，必须先在进程内 fail-closed');
});

test('runCli：合法边界值原样送到 @aap/sdk（含端点值），枚举收窄后进入查询串', async () => {
  const seen: string[] = [];
  const mockFetch: typeof fetch = async input => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    seen.push(new URL(url).pathname + new URL(url).search);
    const { pathname } = new URL(url);
    if (pathname === '/api/v1/approvals') return Response.json([]);
    if (pathname === '/api/v1/rsi/optimizer/proposals') return Response.json({ proposals: [] });
    return Response.json({ message: `unmocked ${pathname}` }, { status: 404 });
  };

  for (const argv of [
    ['approval', 'list', '--status', 'all'],
    ['rsi', 'proposals', '--limit', '500'],
  ]) {
    const io = capture();
    const code = await runCli([...argv, '--json'], { ...io, fetch: mockFetch });
    assert.equal(code, EXIT_OK, `命令 ${argv.join(' ')} 应成功：${io.err}`);
  }

  // 断言查询串按原样透传到 SDK → HTTP，枚举与端点值都没有被 CLI 二次加工
  assert.ok(seen.includes('/api/v1/approvals?status=all'), seen.join('\n'));
  assert.ok(seen.includes('/api/v1/rsi/optimizer/proposals?limit=500'), seen.join('\n'));
});

test('SDK 浏览器纯净度红线：packages/sdk/src 严禁导入任何 node:* 内置模块', () => {
  for (const file of ['packages/sdk/src/index.ts', 'packages/sdk/src/types.ts']) {
    const src = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    assert.doesNotMatch(src, /from\s+['"]node:/, `${file} 不得依赖 node:* 模块`);
  }
});

test('runCli：用法错误在 try 内统一收口为 exit 2 + JSON stderr，且本机命令不受 localhost 环境变量连坐', async () => {
  // 1. --api localhost --json 必须返回 exit 2 且 stderr 为合法 JSON
  const ioHost = capture();
  const codeHost = await runCli(['health', '--api', 'http://localhost:8786', '--json'], ioHost);
  assert.equal(codeHost, EXIT_USAGE);
  assert.equal(JSON.parse(ioHost.err).kind, 'usage_error');

  // 2. --json=maybe 非法布尔值返回 exit 2
  const ioBool = capture();
  assert.equal(await runCli(['health', '--json=maybe'], ioBool), EXIT_USAGE);

  // 3. aap --json 无命令域返回合法 JSON 帮助
  const ioHelp = capture();
  assert.equal(await runCli(['--json'], ioHelp), EXIT_OK);
  const helpObj = JSON.parse(ioHelp.out);
  assert.equal(helpObj.ok, true);
  assert.ok(Array.isArray(helpObj.domains));

  // 4. task list --status 非法值与 task watch --after 负数返回 exit 2
  const ioBadStatus = capture();
  assert.equal(await runCli(['task', 'list', '--status', 'bogus'], ioBadStatus), EXIT_USAGE);
  const ioBadAfter = capture();
  assert.equal(await runCli(['task', 'watch', '11111111-1111-4111-8111-111111111111', '--after', '-3'], ioBadAfter), EXIT_USAGE);

  // 5. AAP_API_URL=http://localhost:8786 不影响本机 release / service check-config 命令
  const ioLocal = capture();
  let seenArgs: readonly string[] = [];
  const codeLocal = await runCli(['release', 'status', '--json'], {
    ...ioLocal,
    env: { AAP_API_URL: 'http://localhost:8786' },
    runLauncher: async args => {
      seenArgs = args;
      return { exitCode: 0, stdout: '{"active":null}\n', stderr: '' };
    },
  });
  assert.equal(codeLocal, EXIT_OK);
  assert.deepEqual(seenArgs, ['release', 'status']);
  const parsedOut = JSON.parse(ioLocal.out);
  assert.equal(parsedOut.ok, true);
  assert.deepEqual(parsedOut.data, { active: null });
});

test('service start/stop 透传本机生命周期回执和等待参数', async () => {
  const cases = [
    { action: 'start', flags: [], receipt: { ok: true, ready: true, pid: 4242, status: 'ready' } },
    { action: 'start', flags: ['--no-wait'], receipt: { ok: true, requested: true, pid: 4242, status: 'starting' } },
    { action: 'stop', flags: ['--wait-ms', '3000'], receipt: { ok: true, stopped: true, status: 'stopped' } },
    { action: 'stop', flags: ['--no-wait'], receipt: { ok: true, requested: true, status: 'stopping' } },
  ];
  for (const { action, flags, receipt } of cases) {
    const io = capture();
    const calls: Array<readonly string[]> = [];
    const exitCode = await runCli(['service', action, ...flags, '--api', 'http://localhost:8786', '--json'], {
      ...io,
      fetch: async () => assert.fail('本机生命周期不得使用远程 SDK health'),
      runLauncher: async args => {
        calls.push(args);
        return { exitCode: 0, stdout: JSON.stringify(receipt), stderr: '' };
      },
    });
    assert.equal(exitCode, EXIT_OK, io.err);
    assert.deepEqual(calls, [[`service-${action}`, ...flags]]);
    assert.deepEqual(JSON.parse(io.out), receipt);
  }
});

test('service start/stop 拒收无终态或非法等待参数', async () => {
  for (const action of ['start', 'stop']) {
    for (const flags of [['--wait-ms'], ['--wait-ms', '150ms'], ['--wait-ms', '0']]) {
      const io = capture();
      assert.equal(await runCli(['service', action, ...flags, '--json'], {
        ...io,
        runLauncher: async () => assert.fail('参数非法时不得启动本机进程'),
      }), EXIT_USAGE);
    }
    const io = capture();
    assert.notEqual(await runCli(['service', action, '--json'], {
      ...io,
      runLauncher: async () => ({ exitCode: 0, stdout: '{"ok":true,"requested":true}', stderr: '' }),
    }), EXIT_OK, '默认等待的成功回执必须明确服务终态');
  }
});

test('launcher 实链回归：release status 直接返回真实非空 JSON，失败命令返回真实 stderr', async () => {
  const runner = createDefaultLauncherRunner(process.env);
  const statusRes = await runner(['release', 'status']);
  assert.equal(statusRes.exitCode, 0);
  assert.ok(statusRes.stdout.trim().length > 0, 'release status stdout 不应为空');
  const parsed = JSON.parse(statusRes.stdout);
  assert.equal(typeof parsed, 'object');

  const badVerify = await runner(['release', 'verify', '--sha', '0'.repeat(40)]);
  assert.notEqual(badVerify.exitCode, 0);
  assert.ok(badVerify.stderr.trim().length > 0, 'release verify 失败时 stderr 不应为空');
});

test('SDK watchTaskEvents：abort 监听器零泄漏、5xx 自动退避重连、坏帧容错与早停 cancel 流', async () => {
  let attempt = 0;
  let cancelled = false;
  const malformed: string[] = [];

  const mockFetch: typeof fetch = async () => {
    attempt += 1;
    // 第 1 次模拟 503 瞬时故障 → 应自动重连
    if (attempt === 1) {
      return Response.json({ message: '暂时不可用' }, { status: 503 });
    }
    // 第 2 次返回包含 1 条坏 JSON 帧 + 1 条正常事件后结束窗口 → 自动续连
    if (attempt === 2) {
      const payload = [
        'data: {"broken_json":',
        '',
        `data: ${JSON.stringify({ seq: 1, kind: 'step.started', version: 1, data: {}, at: '2026-11-24T00:00:00.000Z' } satisfies TaskEvent)}`,
        '',
      ].join('\n');
      return new Response(new ReadableStream({
        start(c) {
          c.enqueue(new TextEncoder().encode(payload));
          c.close();
        },
      }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
    }
    // 第 3 次推送终态事件后保持开放，验证消费端 break 会主动 cancel 底层流
    return new Response(new ReadableStream({
      start(c) {
        c.enqueue(new TextEncoder().encode(
          `data: ${JSON.stringify({ seq: 2, kind: 'task.review', version: 1, data: {}, at: '2026-11-24T00:00:01.000Z' } satisfies TaskEvent)}\n\n`,
        ));
      },
      cancel() {
        cancelled = true;
      },
    }), { status: 200, headers: { 'content-type': 'text/event-stream' } });
  };

  const client = createClient({ baseUrl: 'http://127.0.0.1:8786', fetch: mockFetch });
  const controller = new AbortController();
  const received: TaskEvent[] = [];
  for await (const ev of client.watchTaskEvents('11111111-1111-4111-8111-111111111111', {
    reconnect: true,
    reconnectDelayMs: 5,
    maxReconnectDelayMs: 20,
    signal: controller.signal,
    onMalformedEvent: raw => malformed.push(raw),
  })) {
    received.push(ev);
    if (ev.kind === 'task.review') break;
  }

  assert.equal(attempt, 3);
  assert.equal(malformed.length, 1);
  assert.equal(received.map(e => e.seq).join(','), '1,2');
  assert.equal(cancelled, true, '早停时必须主动 cancel 底层 ReadableStream');
  assert.equal(getEventListeners(controller.signal, 'abort').length, 0, '多次续连后不得残留任何 abort 监听器');
});

test('renderTable：单元格内换行与制表符归一化为单空格，保持单行对齐', () => {
  const table = renderTable(['id', '状态'], [['a\nb', 'c\td\r\ne']]);
  assert.doesNotMatch(table, /[\t\r]/);
  assert.equal(table.split('\n').length, 3, '多行单元格不得撑出额外行');
  assert.equal(table, ['id   状态 ', '---  -----', 'a b  c d e'].join('\n'));
});

test('runCli：命令域级 --help 返回子命令详细参数，submit 自动将大写 UUID 幂等键规范化为小写', async () => {
  for (const argv of [['task', '--help'], ['task', 'submit', '--help'], ['help', 'task']]) {
    const io = capture();
    const code = await runCli(argv, io);
    assert.equal(code, EXIT_OK);
    assert.match(io.out, /aap task submit/);
    assert.match(io.out, /--idempotency-key/);
    assert.match(io.out, /agent\.code-quick-fix\.v1/);
  }

  const jsonHelp = capture();
  assert.equal(await runCli(['task', '--help', '--json'], jsonHelp), EXIT_OK);
  const parsedHelp = JSON.parse(jsonHelp.out) as { ok: boolean; domain: string; usage: string };
  assert.equal(parsedHelp.ok, true);
  assert.equal(parsedHelp.domain, 'task');
  assert.match(parsedHelp.usage, /aap task decide/);

  let receivedKey = '';
  const mockFetch: typeof fetch = async (_input, init) => {
    const headers = new Headers(init?.headers);
    receivedKey = headers.get('idempotency-key') ?? '';
    return Response.json({ id: '11111111-1111-4111-8111-111111111111' }, { status: 201 });
  };
  const submitIo = capture();
  const code = await runCli([
    'task', 'submit',
    '--workflow', 'local.jsonl-summary.v1',
    '--title', '大写 UUID 规范化测试',
    '--idempotency-key', 'A1B2C3D4-E5F6-4789-ABCD-0123456789EF',
    '--input', '{"lines":["{\\"a\\":1}"]}',
    '--json',
  ], { ...submitIo, fetch: mockFetch });
  assert.equal(code, EXIT_OK, submitIo.err);
  assert.equal(receivedKey, 'a1b2c3d4-e5f6-4789-abcd-0123456789ef');
});

test('aap task get 接受状态表格里的短 ID：唯一时解析为完整 UUID，不唯一或不存在时 fail-closed', async () => {
  const FULL = '10f7a2b5-cc50-4f3c-a716-1d17f42de127';
  const OTHER = '10f7a2b5-cc51-4f3c-a716-1d17f42de128';
  const listBody = [
    { id: FULL, title: 'A', workflow: 'local.jsonl-summary.v1', status: 'running', version: 1, updatedAt: '2026-11-24T11:28:17.000Z' },
    { id: OTHER, title: 'B', workflow: 'local.jsonl-summary.v1', status: 'queued', version: 1, updatedAt: '2026-11-24T11:29:17.000Z' },
  ];
  const seen: string[] = [];
  const mockFetch: typeof fetch = async input => {
    const path = new URL(String(input)).pathname;
    seen.push(path);
    if (path.startsWith('/api/v1/tasks/by-prefix/')) {
      const prefix = path.slice('/api/v1/tasks/by-prefix/'.length).toLowerCase();
      return Response.json(listBody.filter(task => task.id.startsWith(prefix)));
    }
    if (path === `/api/v1/tasks/${FULL}`) {
      return Response.json({
        task: listBody[0], steps: [], delivery: null, cursor: 0,
      });
    }
    return Response.json({ message: '未找到' }, { status: 404 });
  };

  // 1. 12 位截断前缀（与 aap status 表格展示形态一致）能被解析并命中完整 UUID。
  const okIo = capture();
  assert.equal(await runCli(['task', 'get', '10f7a2b5-cc50', '--json'], { ...okIo, fetch: mockFetch }), EXIT_OK, okIo.err);
  assert.equal(JSON.parse(okIo.out).task.id, FULL);
  assert.deepEqual(seen, ['/api/v1/tasks/by-prefix/10f7a2b5-cc50', `/api/v1/tasks/${FULL}`]);

  // 2. 完整 UUID（大小写不敏感）不触发列表请求，直接命中。
  seen.length = 0;
  const fullIo = capture();
  assert.equal(await runCli(['task', 'get', FULL.toUpperCase(), '--json'], { ...fullIo, fetch: mockFetch }), EXIT_OK, fullIo.err);
  assert.equal(JSON.parse(fullIo.out).task.id, FULL);
  assert.deepEqual(seen, [`/api/v1/tasks/${FULL}`]);

  // 3. 前缀命中多个：明确拒绝并列出候选，绝不擅自挑一个。
  const ambiguousIo = capture();
  assert.equal(await runCli(['task', 'get', '10f7a2b5', '--json'], { ...ambiguousIo, fetch: mockFetch }), EXIT_USAGE);
  assert.match(ambiguousIo.err, /不唯一/);
  assert.match(ambiguousIo.err, new RegExp(FULL));
  assert.match(ambiguousIo.err, new RegExp(OTHER));

  // 4. 前缀命中 0 个：明确报找不到。
  const missingIo = capture();
  assert.equal(await runCli(['task', 'get', 'deadbeef', '--json'], { ...missingIo, fetch: mockFetch }), EXIT_USAGE);
  assert.match(missingIo.err, /找不到以 deadbeef 开头/);
  const oldApiIo = capture();
  assert.equal(await runCli(['task', 'get', '10f7a2b5', '--json'], {
    ...oldApiIo, fetch: async () => Response.json({ message: 'route not found' }, { status: 404 }),
  }), EXIT_USAGE);
  assert.match(oldApiIo.err, /完整 UUID/);

  // 5. 根本不是 ID：在发请求之前就按用法错误拒绝。
  seen.length = 0;
  const bogusIo = capture();
  assert.equal(await runCli(['task', 'get', 'not-a-task-id', '--json'], { ...bogusIo, fetch: mockFetch }), EXIT_USAGE);
  assert.deepEqual(seen, []);
});
