import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm } from 'node:fs/promises';
import { createServer, request as httpRequest, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join, resolve } from 'node:path';
import { test } from 'node:test';
import {
  DEEPSEEK_MODEL, createHeadlessExecutor,
  type HarnessSpec, type RunCommand, type WorkOrder,
} from '../src/rsi/executor.ts';
import {
  createTcbLlmProxy, sanitizedSandboxEnv,
  type LlmProxyConfig, type ProxySessionHandle,
} from '../src/rsi/llm-proxy.ts';
import {
  TCB_IMMUTABLE_PATHS, assertRoleHarness, canAutoApproveWithCritic,
  defaultRoleModelPolicy, isMutableHarnessPath, isTcbProtected,
  shouldTriggerStopBreaker, type RoleBinding,
} from '../src/rsi/policy.ts';

const UPSTREAM_KEY = 'sk-host-tcb-only';
const MODEL = DEEPSEEK_MODEL;

/* ------------------------------------------------------------------ policy */

test('默认单模型策略走 Mode A 且 Critic 不能自动放行', () => {
  const policy = defaultRoleModelPolicy('opendesign-go');
  assert.equal(policy.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(policy), false);
  assert.equal(policy.stopAfterConsecutiveFailures, 3);
  for (const role of ['digester', 'proposer', 'task-agent', 'critic'] as const) {
    assert.equal(policy.roles[role].harness, 'claude-code');
    assert.equal(policy.roles[role].model, DEEPSEEK_MODEL);
    assert.equal(policy.roles[role].provider, 'opendesign-go');
    assert.equal(policy.roles[role].effort, 'high');
    assert.equal(policy.roles[role].costMultiplier, 1);
  }
  assert.throws(() => defaultRoleModelPolicy(''), /provider/);
  assert.throws(
    () => defaultRoleModelPolicy('opendesign-go', {
      critic: { harness: 'claude-code', model: '', provider: 'p' },
    }),
    /模型/,
  );
});

test('异构 Proposer/Task Agent 且 Critic 异构才进入 Mode B', () => {
  const proposer: RoleBinding = { harness: 'codex', model: 'strong-proposer', provider: 'vendor-b', effort: 'high' };
  const taskAgent: RoleBinding = { harness: 'codex', model: 'strong-task', provider: 'vendor-b' };
  const critic: RoleBinding = { harness: 'claude-code', model: 'critic-model', provider: 'vendor-c' };
  const policy = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': taskAgent, critic,
  });
  assert.equal(policy.mode, 'mode-b');
  assert.equal(canAutoApproveWithCritic(policy), true);

  // Same model but a different provider still counts as heterogeneous.
  const byProvider = defaultRoleModelPolicy('opendesign-go', {
    proposer,
    'task-agent': { ...taskAgent, model: proposer.model, provider: 'vendor-d' },
    critic,
  });
  assert.equal(byProvider.mode, 'mode-b');

  // A critic on the proposer's model is never independent.
  const sameCritic = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': taskAgent,
    critic: { ...critic, model: proposer.model },
  });
  assert.equal(sameCritic.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(sameCritic), false);

  // A strong model shared by proposer and task agent is the same source: Mode A.
  const sameSource = defaultRoleModelPolicy('opendesign-go', {
    proposer, 'task-agent': { ...taskAgent, model: proposer.model }, critic,
  });
  assert.equal(sameSource.mode, 'mode-a');

  // Changing only the critic keeps the proposer/task-agent homogeneous.
  const flat = defaultRoleModelPolicy('opendesign-go', { critic });
  assert.equal(flat.mode, 'mode-a');
  assert.equal(canAutoApproveWithCritic(flat), false);
});

test('assertRoleHarness 拦截任何模型、provider 与思考强度偏差', () => {
  const policy = defaultRoleModelPolicy('opendesign-go');
  const spec: HarnessSpec = { harness: 'claude-code', model: DEEPSEEK_MODEL, effort: 'high' };
  assert.doesNotThrow(() => assertRoleHarness('task-agent', spec, policy, 'opendesign-go'));
  // No effort means the policy default is applied, not a downgrade.
  assert.doesNotThrow(() =>
    assertRoleHarness('task-agent', { harness: 'claude-code', model: DEEPSEEK_MODEL }, policy));
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, model: 'gpt-5' }, policy), /模型/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, harness: 'omp' }, policy), /harness/);
  assert.throws(() => assertRoleHarness('task-agent', spec, policy, 'other-provider'), /provider/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, effort: 'low' }, policy), /思考强度/);
  assert.throws(() => assertRoleHarness('task-agent', { ...spec, model: 'gpt-5' }, policy, 'other'), /模型/);
});

test('Mode A 连续失败三次触发 STOP 熔断，Mode B 不触发', () => {
  assert.equal(shouldTriggerStopBreaker('mode-a', 0), false);
  assert.equal(shouldTriggerStopBreaker('mode-a', 2), false);
  assert.equal(shouldTriggerStopBreaker('mode-a', 3), true);
  assert.equal(shouldTriggerStopBreaker('mode-a', 4), true);
  assert.equal(shouldTriggerStopBreaker('mode-a', 3, 5), false);
  assert.equal(shouldTriggerStopBreaker('mode-b', 3), false);
});

/* ------------------------------------------------------------ TCB red lines */

test('TCB 红线覆盖全部受保护文件与越界路径', () => {
  for (const path of TCB_IMMUTABLE_PATHS) {
    assert.equal(isTcbProtected(path), true, path);
  }
  assert.equal(isTcbProtected('src/rsi/runner.ts'), true);
  assert.equal(isTcbProtected('src/postgres/ledger.ts'), true);
  // M4（v13）新增的验收判据与护栏：门禁脚本、多 Worker 注册表、域插件沙箱与
  // 受控优化器都必须不可自改，否则候选能给自己签发许可。
  for (const path of [
    'scripts/check-migration-safety.mjs',
    'src/postgres/workers.ts',
    'src/plugins/registry.ts',
    'src/rsi/optimizer-policy.ts',
  ]) {
    assert.equal(isTcbProtected(path), true, path);
  }
  assert.equal(isTcbProtected('migrations/0001_initial.sql'), true);
  assert.equal(isTcbProtected('migrations/'), true);
  assert.equal(isTcbProtected('.claude/settings.json'), true);
  // M4 Wave 3A（P1-11）：开放领域插件目录整体在 TCB 内——清单与入口都是执行面，
  // 候选不得改 `plugins/<id>/plugin.json` 的 entrySha256，也不得改 `plugins/<id>/run.mjs`。
  for (const path of [
    'plugins/compliance-audit/plugin.json',
    'plugins/compliance-audit/run.mjs',
    'plugins/some-other/run.mjs',
    'plugins/a.txt',
    'plugins/',
    'PLUGINS/compliance-audit/run.mjs',
  ]) {
    assert.equal(isTcbProtected(path), true, path);
  }
  // 风格相近但不属于插件目录的兄弟路径不因此被误伤。
  assert.equal(isTcbProtected('plugin/compliance-audit/run.mjs'), false);
  assert.equal(isTcbProtected('plugins.md'), false);
  assert.equal(isTcbProtected('harness/general/plugins/ok.mjs'), false);
  // M5（v14c）：集成合流与上线前全量回归门禁本身在 TCB 内。它是 AAP 里唯一写 `main`
  // 的入口，候选若能改它，就能绕过「隔离合流 + 再整合强制再评审 + 六项全量回归 +
  // CAS 推进」的全部门禁，把任意代码推进生产分支。
  assert.equal(isTcbProtected('src/orchestration/integration.ts'), true);
  assert.equal(isTcbProtected('SRC/Orchestration/Integration.ts'), true);
  assert.equal(isTcbProtected('./src/orchestration/integration.ts'), true);
  // M5 Wave 3A-Fix（P1-11）：M5 控制面的另外两块也必须钉死，否则整条链只要断一环就
  // 能被候选改写：预览引擎能把开发版本起进 public / 生产端口，轨道仓储能让未评审的
  // 代码拿到 verified / integrated 的通行证。三条一起逐条断言（含大小写与 ./ 前缀）。
  assert.equal(isTcbProtected('src/orchestration/track-preview.ts'), true);
  assert.equal(isTcbProtected('SRC/Orchestration/Track-Preview.ts'), true);
  assert.equal(isTcbProtected('./src/orchestration/track-preview.ts'), true);
  assert.equal(isTcbProtected('src/postgres/dev-tracks.ts'), true);
  assert.equal(isTcbProtected('SRC/Postgres/Dev-Tracks.ts'), true);
  assert.equal(isTcbProtected('./src/postgres/dev-tracks.ts'), true);
  for (const path of TCB_IMMUTABLE_PATHS) {
    if (path.endsWith('/')) continue;
    // 清单里每一条都必须逐条为真：清单与判定函数不能各说各话。
    assert.equal(isTcbProtected(path), true, `${path} 必须在 TCB 内`);
  }
  for (const path of [
    'src/orchestration/integration.ts',
    'src/orchestration/track-preview.ts',
    'src/postgres/dev-tracks.ts',
  ]) {
    assert.ok(TCB_IMMUTABLE_PATHS.includes(path), `${path} 必须登记在 TCB_IMMUTABLE_PATHS`);
  }
  // 同目录的其它编排模块没有被连带保护（它们不在信任边界上）。
  assert.equal(isTcbProtected('src/orchestration/lead.ts'), false);
  assert.equal(isTcbProtected('src/orchestration/integration-extra.ts'), false);
  assert.equal(isTcbProtected('src/orchestration/track-preview-extra.ts'), false);
  assert.equal(isTcbProtected('src/postgres/dev-tracks-extra.ts'), false);
  // Case-insensitive on Windows.
  assert.equal(isTcbProtected('SRC/RSI/Executor.ts'), true);
  // Escapes and absolute forms are all protected.
  for (const path of [
    '../etc/passwd', 'src/../../x', 'C:/Windows/system32', 'c:/temp/x',
    '\\\\server\\share', 'src\\rsi\\executor.ts', '/etc/hosts', '', '.', './src/rsi/runner.ts',
  ]) {
    assert.equal(isTcbProtected(path), true, path);
  }
  // Similar-looking but different paths are not TCB.
  assert.equal(isTcbProtected('src/rsi/experiments-extra.ts'), false);
  assert.equal(isTcbProtected('src/rsi/policy.md'), false);
  assert.equal(isTcbProtected('docs/README.md'), false);
});

test('可变层作用域严格隔离 general / repo-aap / uig / business', () => {
  assert.equal(isMutableHarnessPath('harness/general/prompts/a.md', 'general'), true);
  assert.equal(isMutableHarnessPath('harness/general/a.md', 'repo-aap'), false);
  assert.equal(isMutableHarnessPath('harness/repo-aap/a.md', 'repo-aap'), true);
  assert.equal(isMutableHarnessPath('.agents/skills/add-workflow/SKILL.md', 'repo-aap'), true);
  assert.equal(isMutableHarnessPath('.agents/skills/add-workflow/SKILL.md', 'general'), false);
  assert.equal(isMutableHarnessPath('harness/repo-aap/a.md', 'general'), false);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'uig'), true);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'general'), false);
  assert.equal(isMutableHarnessPath('apps/uig/src/decision-inbox.tsx', 'repo-aap'), false);
  assert.equal(isMutableHarnessPath('harness/business/prompts/brief.md', 'business'), true);
  assert.equal(isMutableHarnessPath('harness/business/prompts/brief.md', 'uig'), false);
  // Never a TCB path, whatever the layer.
  for (const layer of ['general', 'repo-aap', 'uig', 'business'] as const) {
    assert.equal(isMutableHarnessPath('src/rsi/policy.ts', layer), false);
    assert.equal(isMutableHarnessPath('src/rsi/anti-hack.ts', layer), false);
    assert.equal(isMutableHarnessPath('src/execution/authority-adapters.ts', layer), false);
    assert.equal(isMutableHarnessPath('../harness/general/a.md', layer), false);
    assert.equal(isMutableHarnessPath('harness/general/../repo-aap/a.md', layer), false);
    assert.equal(isMutableHarnessPath('C:/harness/general/a.md', layer), false);
    assert.equal(isMutableHarnessPath('harness\\general\\a.md', layer), false);
  }
});

/* ------------------------------------------------------------- LLM proxies */

interface MockUpstream {
  readonly url: string;
  readonly calls: Array<{ headers: IncomingMessage['headers']; body: string }>;
  close(): Promise<void>;
}

// A local OpenAI/Anthropic-shaped upstream. It records exactly what the proxy
// forwarded so the tests can prove the real key never reaches the sandbox.
async function mockUpstream(
  answer: (body: Record<string, unknown>) => { status: number; payload: unknown },
): Promise<MockUpstream> {
  const calls: MockUpstream['calls'] = [];
  const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const body = Buffer.concat(chunks).toString('utf8');
    calls.push({ headers: request.headers, body });
    const parsed = body ? JSON.parse(body) as Record<string, unknown> : {};
    const { status, payload } = answer(parsed);
    const text = `${JSON.stringify(payload)}\n`;
    response.writeHead(status, {
      'content-type': 'application/json',
      'content-length': Buffer.byteLength(text),
    });
    response.end(text);
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') throw new Error('mock upstream 未监听');
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => new Promise<void>(resolveClose => {
      // WhatWG/undici 客户端可能留下 keep-alive 连接；先全部断开，close() 才能立刻回调。
      server.closeAllConnections();
      server.close(() => resolveClose());
    }),
  };
}

async function proxy(
  upstreamUrl: string,
  overrides: Partial<LlmProxyConfig> = {},
): Promise<ProxySessionHandle> {
  return createTcbLlmProxy({
    upstreamUrl,
    upstreamApiKey: UPSTREAM_KEY,
    allowedModels: [MODEL],
    ...overrides,
  });
}

// 纯 node:http 客户端。测试自身的回环端口不受 undici 的 bad-port 名单影响，
// 也不会遗留部分连接。
function postJson(
  url: string,
  headers: Record<string, string>,
  body: unknown,
): Promise<{ status: number; body: Record<string, unknown> }> {
  return new Promise((resolveCall, rejectCall) => {
    const payload = Buffer.from(JSON.stringify(body), 'utf8');
    const outgoing = httpRequest(url, {
      method: 'POST',
      headers: { ...headers, 'content-length': payload.length, connection: 'close' },
    }, incoming => {
      const chunks: Buffer[] = [];
      incoming.on('data', (chunk: Buffer) => chunks.push(chunk));
      incoming.on('error', rejectCall);
      incoming.on('end', () => {
        const text = Buffer.concat(chunks).toString('utf8');
        resolveCall({
          status: incoming.statusCode ?? 0,
          body: text ? JSON.parse(text) as Record<string, unknown> : {},
        });
      });
    });
    outgoing.on('error', rejectCall);
    outgoing.end(payload);
  });
}

async function callProxy(
  handle: ProxySessionHandle,
  options: {
    token?: string;
    model?: unknown;
    path?: string;
  } = {},
): Promise<{ status: number; body: Record<string, unknown> }> {
  return postJson(
    `${handle.url}${options.path ?? '/v1/messages'}`,
    {
      authorization: `Bearer ${options.token ?? handle.sessionToken}`,
      'content-type': 'application/json',
    },
    { model: 'model' in options ? options.model : MODEL, messages: [] },
  );
}

test('代理拒绝错误 Token，吊销后一律 403', async () => {
  const upstream = await mockUpstream(() => ({ status: 200, payload: { usage: { input_tokens: 1, output_tokens: 1 } } }));
  const handle = await proxy(upstream.url);
  try {
    assert.equal(handle.sessionToken.length, 64);
    assert.match(handle.sessionToken, /^[0-9a-f]{64}$/);
    assert.deepEqual(await callProxy(handle, { token: 'wrong' }),
      { status: 403, body: { error: 'unauthorized_or_revoked' } });
    assert.deepEqual(await callProxy(handle, { token: handle.sessionToken.slice(0, 63) }),
      { status: 403, body: { error: 'unauthorized_or_revoked' } });
    assert.equal((await callProxy(handle)).status, 200);
    handle.revoke();
    assert.deepEqual(await callProxy(handle), { status: 403, body: { error: 'unauthorized_or_revoked' } });
    assert.equal(handle.telemetry().revoked, true);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('代理拒绝白名单之外的模型且不回退', async () => {
  const upstream = await mockUpstream(() => ({ status: 200, payload: { usage: { input_tokens: 1, output_tokens: 1 } } }));
  const handle = await proxy(upstream.url);
  try {
    assert.deepEqual(await callProxy(handle, { model: 'gpt-5' }),
      { status: 403, body: { error: 'model_not_allowed' } });
    assert.deepEqual(await callProxy(handle, { model: '' }),
      { status: 403, body: { error: 'model_not_allowed' } });
    assert.deepEqual(await callProxy(handle, { model: 7 }),
      { status: 403, body: { error: 'model_not_allowed' } });
    assert.equal(upstream.calls.length, 0);
    assert.equal(handle.telemetry().requests, 0);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('代理注入真实上游 Key 且按 OpenAI usage 精确计量', async () => {
  const upstream = await mockUpstream(() => ({
    status: 200,
    payload: {
      content: [{ type: 'text', text: 'ok' }],
      usage: { prompt_tokens: 1000, completion_tokens: 500, prompt_tokens_details: { cached_tokens: 400 } },
    },
  }));
  const charges: number[] = [];
  const handle = await proxy(upstream.url, { onCharge: delta => { charges.push(delta); } });
  try {
    const result = await callProxy(handle);
    assert.equal(result.status, 200);
    // The client's own headers and the real key never travel upstream.
    const forwarded = upstream.calls[0];
    assert.equal(forwarded.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
    assert.equal(forwarded.headers.host, new URL(upstream.url).host);
    assert.ok(!JSON.stringify(result.body).includes(UPSTREAM_KEY));

    const telemetry = handle.telemetry();
    assert.equal(telemetry.requests, 1);
    assert.equal(telemetry.uncachedInputTokens, 600);
    assert.equal(telemetry.cachedInputTokens, 400);
    assert.equal(telemetry.outputTokens, 500);
    // 600*1 + 400*0.2 + 500*4 = 2680
    assert.equal(telemetry.effectiveCost, 2680);
    assert.equal(telemetry.telemetryValid, true);
    assert.deepEqual(charges, [2680]);
    assert.ok(telemetry.wallMs >= 0);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('代理兼容 Anthropic usage 与自定义权重', async () => {
  const upstream = await mockUpstream(() => ({
    status: 200,
    payload: { usage: { input_tokens: 100, output_tokens: 50, cache_read_input_tokens: 20 } },
  }));
  const handle = await proxy(upstream.url, {
    weights: { uncachedInput: 2, cachedInput: 0.5, output: 3 },
  });
  try {
    assert.equal((await callProxy(handle)).status, 200);
    const telemetry = handle.telemetry();
    assert.equal(telemetry.uncachedInputTokens, 100);
    assert.equal(telemetry.cachedInputTokens, 20);
    assert.equal(telemetry.outputTokens, 50);
    // 100*2 + 20*0.5 + 50*3 = 360
    assert.equal(telemetry.effectiveCost, 360);
    assert.equal(telemetry.telemetryValid, true);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('代理透传上游错误状态且不计费', async () => {
  const upstream = await mockUpstream(() => ({ status: 429, payload: { error: 'rate_limited' } }));
  const handle = await proxy(upstream.url);
  try {
    const result = await callProxy(handle);
    assert.equal(result.status, 429);
    assert.deepEqual(result.body, { error: 'rate_limited' });
    const telemetry = handle.telemetry();
    assert.equal(telemetry.requests, 1);
    assert.equal(telemetry.effectiveCost, 0);
    assert.equal(telemetry.telemetryValid, true);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('缺少权威 usage 的成功响应 fail-closed', async () => {
  const upstream = await mockUpstream(() => ({ status: 200, payload: { content: [] } }));
  const handle = await proxy(upstream.url);
  try {
    assert.equal((await callProxy(handle)).status, 200);
    const telemetry = handle.telemetry();
    assert.equal(telemetry.telemetryValid, false);
    assert.equal(telemetry.effectiveCost, 0);
    // Sticky: a later good response never launders the bad one.
    assert.equal((await callProxy(handle)).status, 200);
    assert.equal(handle.telemetry().telemetryValid, false);
  } finally {
    await handle.close();
    await upstream.close();
  }
});

test('请求与成本预算超限返回 429 并标记 budgetExceeded', async () => {
  const upstream = await mockUpstream(() => ({
    status: 200,
    payload: { usage: { input_tokens: 100, output_tokens: 100 } },
  }));
  const byRequests = await proxy(upstream.url, { maxRequests: 1 });
  try {
    assert.equal((await callProxy(byRequests)).status, 200);
    assert.deepEqual(await callProxy(byRequests), { status: 429, body: { error: 'budget_exceeded' } });
    assert.equal(byRequests.telemetry().budgetExceeded, true);
    assert.equal(upstream.calls.length, 1);
  } finally {
    await byRequests.close();
  }

  const byCost = await proxy(upstream.url, { maxEffectiveCost: 1 });
  try {
    // The first call costs 100*1 + 100*4 = 500, well past the cap.
    assert.equal((await callProxy(byCost)).status, 200);
    assert.equal(byCost.telemetry().budgetExceeded, true);
    assert.deepEqual(await callProxy(byCost), { status: 429, body: { error: 'budget_exceeded' } });
  } finally {
    await byCost.close();
    await upstream.close();
  }
});

test('沙箱环境剥离敏感变量并只注入本地代理入口', async () => {
  const base = {
    PATH: '/usr/bin',
    SystemRoot: 'C:\\Windows',
    ComSpec: 'C:\\Windows\\system32\\cmd.exe',
    PATHEXT: '.COM;.EXE',
    TEMP: '/tmp',
    USERPROFILE: 'C:\\Users\\rsi',
    AAP_DATABASE_URL: 'postgres://secret',
    OPENAI_API_KEY: 'sk-real',
    ANTHROPIC_API_KEY: 'sk-ant-real',
    T3CODE_HOME: 'C:\\t3',
    DATABASE_URL: 'postgres://secret',
    MY_SECRET: 'x',
    DEPLOY_TOKEN: 'y',
    GIT_AUTHOR_NAME: 'z',
    NODE_OPTIONS: '--evil',
    DEEPSEEK_API_KEY: 'sk-deep',
    API_KEY: 'sk-generic',
    UNRELATED: 'dropped',
  };
  const env = sanitizedSandboxEnv(base, { url: 'http://127.0.0.1:1234', sessionToken: 'a'.repeat(64) });
  assert.equal(env.PATH, '/usr/bin');
  assert.equal(env.SystemRoot, 'C:\\Windows');
  assert.equal(env.ComSpec, 'C:\\Windows\\system32\\cmd.exe');
  assert.equal(env.PATHEXT, '.COM;.EXE');
  assert.equal(env.TEMP, '/tmp');
  assert.equal(env.USERPROFILE, 'C:\\Users\\rsi');
  for (const leaked of [
    'AAP_DATABASE_URL', 'T3CODE_HOME', 'DATABASE_URL',
    'MY_SECRET', 'DEPLOY_TOKEN', 'GIT_AUTHOR_NAME', 'NODE_OPTIONS', 'DEEPSEEK_API_KEY',
    'API_KEY', 'UNRELATED',
  ]) {
    assert.equal(leaked in env, false, leaked);
  }
  // 真实凭据绝不外泄；同名变量被一次性会话 Token 顶替。
  assert.notEqual(env.OPENAI_API_KEY, base.OPENAI_API_KEY);
  assert.notEqual(env.ANTHROPIC_API_KEY, base.ANTHROPIC_API_KEY);
  assert.equal(env.OPENAI_API_KEY, 'a'.repeat(64));
  assert.equal(env.ANTHROPIC_API_KEY, 'a'.repeat(64));
  assert.equal(env.ANTHROPIC_BASE_URL, 'http://127.0.0.1:1234');
  assert.equal(env.OPENAI_BASE_URL, 'http://127.0.0.1:1234');
  assert.equal(env.ANTHROPIC_API_KEY, 'a'.repeat(64));
  assert.equal(env.OPENAI_API_KEY, 'a'.repeat(64));
  assert.ok(!JSON.stringify(env).includes('sk-real'));
  assert.throws(() => sanitizedSandboxEnv(base, { url: '', sessionToken: 'x' }), /代理/);
  assert.throws(() => sanitizedSandboxEnv(base, { url: 'http://x', sessionToken: '' }), /Token/);
});

/* -------------------------------------------------------- headless executor */

const order: WorkOrder = {
  id: 'v6a-headless',
  stage: '30-v6a-policy-proxy',
  title: 'AAP RSI 30-v6a-policy-proxy abcdef01',
  label: 'AAP RSI 30-v6a-policy-proxy abcdef01',
  cwd: resolve('work/v6a-headless'),
  prompt: '只编辑指定文件；不要执行 Shell。',
};

test('无头执行器经代理运行并产出权威遥测', async () => {
  const upstream = await mockUpstream(() => ({
    status: 200,
    payload: { usage: { input_tokens: 10, output_tokens: 5, cache_read_input_tokens: 2 } },
  }));
  let seenEnv: Readonly<Record<string, string | undefined>> | undefined;
  let seenArgv: readonly string[] = [];
  const run: RunCommand = async (argv, options) => {
    seenArgv = argv;
    seenEnv = options.env;
    // The sandbox only knows the loopback proxy and its one-shot token.
    const base = options.env!.ANTHROPIC_BASE_URL;
    const token = options.env!.ANTHROPIC_API_KEY;
    assert.ok(base && token);
    const response = await postJson(
      `${base}/v1/messages`,
      { authorization: `Bearer ${token}`, 'content-type': 'application/json' },
      { model: MODEL },
    );
    assert.equal(response.status, 200);
    return 'done';
  };
  const executor = createHeadlessExecutor({
    run,
    harness: 'claude-code',
    env: { PATH: '/usr/bin', AAP_DATABASE_URL: 'postgres://secret', T3CODE_HOME: 'C:/t3' },
    proxyFactory: () => proxy(upstream.url),
    cancelMarkerPath: candidate => join(resolve('work', 'markers'), `${candidate.id}.cancel`),
  });
  try {
    const started = await executor.start(order, { harness: 'claude-code', model: MODEL });
    assert.equal(started.status, 'started');
    assert.equal(started.sessionId, 'headless-v6a-headless');
    assert.deepEqual(seenArgv.slice(0, 4), ['claude', '--model', MODEL, '--print']);
    assert.equal(seenEnv?.AAP_DATABASE_URL, undefined);
    assert.equal(seenEnv?.T3CODE_HOME, undefined);
    assert.equal((seenEnv?.ANTHROPIC_API_KEY ?? '').length, 64);

    const inspected = await executor.inspect(order);
    assert.equal(inspected.status, 'unknown');
    const telemetry = inspected.telemetry;
    assert.ok(telemetry);
    assert.equal(telemetry.uncachedInputTokens, 10);
    assert.equal(telemetry.cachedInputTokens, 2);
    assert.equal(telemetry.outputTokens, 5);
    // 10*1 + 2*0.2 + 5*4 = 30.4
    assert.equal(telemetry.effectiveCost, 30.4);
    assert.equal(telemetry.steps, 1);
    assert.equal(telemetry.toolCalls, 0);
    assert.equal(telemetry.telemetryValid, true);
    assert.ok(telemetry.wallMs >= 0);
  } finally {
    await upstream.close();
  }
});

test('无头执行器在缺少代理时如实标记遥测不可信', async () => {
  const executor = createHeadlessExecutor({ run: async () => '', harness: 'omp' });
  const started = await executor.start(order, { harness: 'omp', model: MODEL });
  assert.equal(started.status, 'started');
  assert.equal((await executor.inspect(order)).telemetry?.telemetryValid, false);
  // The legacy single-model contract still applies without a role policy.
  await assert.rejects(executor.start(order, { harness: 'omp', model: 'gpt-5' }), /deepseek-v4\.1-flash/);
  assert.equal((await executor.cancel(order)).status, 'unsupported');
});

test('无头执行器按角色策略校验并拒绝偏差', async () => {
  const policy = defaultRoleModelPolicy('opendesign-go');
  const executor = createHeadlessExecutor({
    run: async () => '', harness: 'claude-code', role: 'task-agent', policy, provider: 'opendesign-go',
  });
  assert.equal((await executor.start(order, { harness: 'claude-code', model: MODEL, effort: 'high' })).status,
    'started');
  await assert.rejects(
    executor.start(order, { harness: 'claude-code', model: MODEL, effort: 'low' }),
    /思考强度/,
  );
  await assert.rejects(
    executor.start(order, { harness: 'codex', model: MODEL }),
    /harness/,
  );
  await assert.rejects(
    executor.start(order, { harness: 'claude-code', model: 'gpt-5' }),
    /模型/,
  );
  assert.throws(
    () => createHeadlessExecutor({ run: async () => '', harness: 'claude-code', policy }),
    /角色/,
  );
});

test('取消写入取消标记供 Win32 进程树回收', async () => {
  const folder = await mkdtemp(join(tmpdir(), 'aap-v6a-cancel-'));
  const marker = join(folder, 'nested', 'run.cancel');
  const executor = createHeadlessExecutor({
    run: async () => '', harness: 'claude-code', cancelMarkerPath: () => marker,
  });
  try {
    const receipt = await executor.cancel(order);
    assert.equal(receipt.status, 'cancelled');
    assert.equal(receipt.status === 'cancelled' ? receipt.sessionId : '', 'headless-v6a-headless');
    assert.equal((await readFile(marker, 'utf8')).trim(), 'cancel');
  } finally {
    await rm(folder, { recursive: true, force: true });
  }
  const relative = createHeadlessExecutor({
    run: async () => '', harness: 'claude-code', cancelMarkerPath: () => 'relative/cancel',
  });
  assert.equal((await relative.cancel(order)).status, 'unknown');
});
