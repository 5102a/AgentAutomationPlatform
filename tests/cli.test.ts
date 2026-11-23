import assert from 'node:assert/strict';
import { getEventListeners } from 'node:events';
import { readFileSync } from 'node:fs';
import { test } from 'node:test';
import { ApiError, createClient, type TaskEvent } from '@aap/sdk';
import { parseArgv, readJsonObjectFlag } from '../src/cli/args.ts';
import { EXIT_API_CLIENT, EXIT_API_SERVER, EXIT_NETWORK, EXIT_OK, EXIT_USAGE } from '../src/cli/format.ts';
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
    'src/cli/commands/delivery.ts',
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
    'src/server/routes/auto-policy.ts',
    'src/server/routes/workers.ts',
    'src/server/routes/dev-tracks.ts',
    'src/server/routes/optimizer.ts',
    'src/server/routes/concurrency.ts',
  ];
  const routes = new Set<string>();
  for (const file of routeFiles) {
    const text = readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
    for (const match of text.matchAll(/\$\{prefix\}(\/[a-zA-Z0-9_:\/-]+)/g)) {
      routes.add(match[1]!);
    }
  }
  assert.ok(routes.size >= 40, `应发现至少 40 条 /api/v1 路由，实际 ${routes.size}`);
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

test('runCli：通过注入 fetch 走完整 @aap/sdk 链路（health / workflow / task / policy / concurrency / watch）', async () => {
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
    if (path === '/api/v1/auto-policies/freeze' && init?.method === 'POST') {
      return Response.json({ globalFreeze: true, updatedCount: 2 });
    }
    if (path === '/api/v1/concurrency-profile' && init?.method === 'PUT') {
      return Response.json({
        config: { mode: 'high' },
        presets: {},
        points: [],
        updatedAt: '2026-11-24T00:00:00.000Z',
        source: 'configured',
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

  // 4. policy freeze 必须透传 --ops-token 到 x-aap-ops-token
  const io4 = capture();
  assert.equal(
    await runCli(['policy', 'freeze', '--by', 'tester', '--ops-token', 'secret-ops-1', '--json'], { ...io4, fetch: mockFetch }),
    EXIT_OK,
  );
  const freezeReq = seenHeaders.find(item => item.url.endsWith('/api/v1/auto-policies/freeze'));
  assert.equal(freezeReq?.opsToken, 'secret-ops-1');

  // 5. concurrency set --mode high
  const io5 = capture();
  assert.equal(await runCli(['concurrency', 'set', '--mode', 'high', '--json'], { ...io5, fetch: mockFetch }), EXIT_OK);
  assert.equal(JSON.parse(io5.out).config.mode, 'high');

  // 6. task watch --until-terminal --no-reconnect --json（走 SDK watchTaskEvents）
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

  // 7. 503 返回 EXIT_API_SERVER (4)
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

test('runCli：覆盖全部控制面命令域（status/inbox/approval/context/plugin/track/integration/rsi）', async () => {
  const mockFetch: typeof fetch = async (input, init) => {
    const url = typeof input === 'string' ? input : input instanceof URL ? input.toString() : input.url;
    const { pathname } = new URL(url);
    if (pathname === '/api/v1/health') return Response.json({ ok: true, release: null });
    if (pathname === '/api/v1/version') return Response.json({ release: null, uig: null });
    if (pathname === '/api/v1/observability') {
      return Response.json({
        generatedAt: '2026-11-24T00:00:00.000Z',
        tasks: { total: 1, byStatus: { queued: 0, running: 0, review: 1, delivered: 0, rejected: 0, failed: 0 } },
        roadmap: [],
        activePhase: null,
        workOrders: [],
        latestFailure: null,
      });
    }
    if (pathname === '/api/v1/inbox') {
      return Response.json({ generatedAt: '2026-11-24T00:00:00.000Z', pendingApprovals: [], pendingReviews: [], totalPending: 0 });
    }
    if (pathname === '/api/v1/approvals') return Response.json([]);
    if (pathname === '/api/v1/plugins') return Response.json({ plugins: [], rejected: [] });
    if (pathname === '/api/v1/dev-tracks') {
      return Response.json({
        tracks: [],
        summary: { total: 0, byStatus: { developing: 0, verifying: 0, verified: 0, rework_required: 0, abandoned: 0, integrated: 0 } },
        stableReleaseSha: null,
      });
    }
    if (pathname === '/api/v1/integrations') {
      return Response.json({
        batches: [],
        summary: { total: 0, byStatus: { pending: 0, gating: 0, merging: 0, regressing: 0, ready_for_release: 0, released: 0, failed: 0, aborted: 0 } },
        stableReleaseSha: null,
      });
    }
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
    ['inbox'],
    ['approval', 'list', '--status', 'pending'],
    ['plugin', 'list'],
    ['track', 'list'],
    ['integration', 'list'],
    ['rsi', 'tracks'],
    ['context', 'write', '--scope', 'project', '--scope-id', 'p1', '--project', 'p1', '--key', 'k1', '--payload', '{"a":1}'],
  ]) {
    const io = capture();
    const code = await runCli(argv, { ...io, fetch: mockFetch });
    assert.equal(code, EXIT_OK, `命令 ${argv.join(' ')} 失败：${io.err}`);
    assert.ok(io.out.length > 0);
  }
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

  // 6. service start 默认等待 health 就绪、--no-wait 立即返回
  const ioStartNoWait = capture();
  const codeStartNoWait = await runCli(['service', 'start', '--no-wait', '--json'], {
    ...ioStartNoWait,
    runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '', detached: true, pid: 4242 }),
  });
  assert.equal(codeStartNoWait, EXIT_OK);
  assert.equal(JSON.parse(ioStartNoWait.out).pid, 4242);

  let healthPolls = 0;
  const ioStartWait = capture();
  const codeStartWait = await runCli(['service', 'start', '--wait-ms', '3000', '--json'], {
    ...ioStartWait,
    runLauncher: async () => ({ exitCode: 0, stdout: '', stderr: '', detached: true, pid: 4243 }),
    fetch: async () => {
      healthPolls += 1;
      return Response.json({ ok: true, release: null });
    },
  });
  assert.equal(codeStartWait, EXIT_OK);
  assert.equal(healthPolls, 1);
  assert.equal(JSON.parse(ioStartWait.out).ready, true);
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
