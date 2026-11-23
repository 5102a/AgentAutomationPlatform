import assert from 'node:assert/strict';
import { randomUUID } from 'node:crypto';
import { mkdtemp, readdir, readFile, rm, stat } from 'node:fs/promises';
import { createServer, type IncomingMessage, type Server, type ServerResponse } from 'node:http';
import { tmpdir } from 'node:os';
import { join } from 'node:path';
import { test } from 'node:test';
import { localBackend, planSteps, type Claim, type JsonObject } from '@aap/core';
import { artifactName, fileSha256 } from '../src/artifacts.ts';
import {
  DEFAULT_LLM_TOURNAMENT_MODEL,
  DEFAULT_TOURNAMENT_POINT_ID,
  LLM_TOURNAMENT_WORKFLOW_ID,
  acceptsLlmTournamentInput,
  llmTournamentCapabilities,
  llmTournamentInput,
  llmTournamentWorkflow,
  parseLlmTournamentInput,
} from '../src/local/llm-tournament-workflow.ts';
import { resolvePointPolicy } from '../src/orchestration/concurrency-profile.ts';
import { TournamentError } from '../src/orchestration/tournament.ts';
import { createTcbLlmProxy, type LlmProxyConfig, type ProxySessionHandle } from '../src/rsi/llm-proxy.ts';
import { Check } from 'typebox/value';

/**
 * `local.llm-tournament.v1` 业务工作流的单测。
 *
 * 全部经**本机回环** mock 上游 + 真实 `createTcbLlmProxy`，不连公网。每条用例钉死一个
 * 真实事故面：档位/覆写没生效、代理绕过或遥测缺失仍放行、确定性门禁被绕过、交换位置
 * 的偏置没被抓到、产物被覆盖或摘要失真。
 */

const UPSTREAM_KEY = 'sk-tournament-host-only-never-leak-2468';
const MODEL = DEFAULT_LLM_TOURNAMENT_MODEL;

const isJudgeRequest = (body: Record<string, unknown>): boolean => {
  const messages = body.messages;
  if (!Array.isArray(messages) || messages.length === 0) return false;
  const system = (messages[0] as { content?: unknown }).content;
  return typeof system === 'string' && system.includes('blind tournament judge');
};

const perspectiveOf = (body: Record<string, unknown>): string => {
  const messages = body.messages as Array<{ content?: unknown }>;
  const system = String(messages[0]?.content ?? '');
  return /【(.+?)】/.exec(system)?.[1] ?? '通用';
};

const candidateBlocks = (body: Record<string, unknown>): { a: string; b: string } => {
  const messages = body.messages as Array<{ content?: unknown }>;
  const user = String(messages[1]?.content ?? '');
  const aStart = user.indexOf('候选 A:');
  const bStart = user.indexOf('候选 B:');
  assert.ok(aStart >= 0 && bStart > aStart, '裁判请求必须包含候选 A / B 区块');
  return {
    a: user.slice(aStart + '候选 A:'.length, bStart).trim(),
    b: user.slice(bStart + '候选 B:'.length).trim(),
  };
};

const qualityOf = (text: string): number => Number(/质量(\d+)/.exec(text)?.[1] ?? NaN);

const DEFAULT_USAGE = {
  prompt_tokens: 100,
  completion_tokens: 40,
  prompt_tokens_details: { cached_tokens: 20 },
};

const chatPayload = (
  content: string,
  usage: Record<string, unknown> | null = DEFAULT_USAGE,
): Record<string, unknown> => ({
  id: `chatcmpl-${content.length}`,
  model: MODEL,
  choices: [{ index: 0, message: { role: 'assistant', content }, finish_reason: 'stop' }],
  ...(usage === null ? {} : { usage }),
});

interface MockUpstream {
  readonly url: string;
  readonly calls: Array<{ readonly body: Record<string, unknown> }>;
  close(): Promise<void>;
}

async function createMockUpstream(
  answer: (body: Record<string, unknown>, callIndex: number) => { status: number; payload: unknown },
): Promise<MockUpstream> {
  const calls: Array<{ body: Record<string, unknown> }> = [];
  const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const index = calls.length;
    calls.push({ body: parsed });
    const { status, payload } = answer(parsed, index);
    const text = `${JSON.stringify(payload)}\n`;
    response.writeHead(status, {
      'content-type': 'application/json; charset=utf-8',
      'content-length': Buffer.byteLength(text),
    });
    response.end(text);
  });
  await new Promise<void>(resolveListen => server.listen(0, '127.0.0.1', resolveListen));
  const address = server.address();
  if (!address || typeof address === 'string') {
    server.close();
    throw new Error('mock upstream 未监听到本地回环端口。');
  }
  return {
    url: `http://127.0.0.1:${address.port}`,
    calls,
    close: () => new Promise<void>(resolveClose => {
      server.closeAllConnections();
      server.close(() => resolveClose());
    }),
  };
}

function makeClaim(
  stepKey: 'prepare' | 'execute' | 'verify',
  input: JsonObject,
  options: {
    taskId?: string;
    stepId?: string;
    version?: number;
    upstreams?: Claim['upstreams'];
  } = {},
): Claim {
  const planned = planSteps(llmTournamentWorkflow().steps).find(item => item.key === stepKey);
  assert.ok(planned);
  return {
    taskId: options.taskId ?? randomUUID(),
    stepId: options.stepId ?? randomUUID(),
    key: planned.key,
    capability: planned.capability,
    version: options.version ?? 1,
    attempt: 1,
    input,
    upstreams: options.upstreams ?? {},
  };
}

async function openProxy(upstreamUrl: string, overrides: Partial<LlmProxyConfig> = {}): Promise<ProxySessionHandle> {
  return createTcbLlmProxy({
    upstreamUrl,
    upstreamApiKey: UPSTREAM_KEY,
    allowedModels: [MODEL],
    ...overrides,
  });
}

/** 每个候选视角对应的生成文本。 */
function generationByPerspective(texts: Record<string, string>) {
  return (body: Record<string, unknown>): { status: number; payload: unknown } => {
    const perspective = perspectiveOf(body);
    const text = texts[perspective];
    if (text === undefined) return { status: 500, payload: { error: `unknown perspective ${perspective}` } };
    return { status: 200, payload: chatPayload(text) };
  };
}

/** 诚实裁判：按候选文本内的「质量N」判高者；相同判平。 */
function honestJudge(parts: { a: string; b: string }): Record<string, unknown> {
  const a = qualityOf(parts.a);
  const b = qualityOf(parts.b);
  const winner = a === b ? 'tie' : (a > b ? 'A' : 'B');
  return chatPayload(JSON.stringify({ winner, rationale: `质量 A=${a} B=${b}` }));
}

/** 只会选「第一个参数」的坏裁判：交换位置后两次各指向不同候选。 */
function firstSlotJudge(): Record<string, unknown> {
  return chatPayload(JSON.stringify({ winner: 'A', rationale: '总是选择第一位' }));
}

const PROMPT = '为 AAP 锦标赛工作流生成一份可验收的业务答案。';

/** 跑一次完整 prepare -> execute，返回各步回执与 backend。 */
async function runExecute(
  capabilities: ReturnType<typeof llmTournamentCapabilities>,
  input: JsonObject,
): Promise<{ prepareOut: JsonObject; executeOut: JsonObject; backend: ReturnType<typeof localBackend> }> {
  const backend = localBackend(capabilities);
  const taskId = randomUUID();
  const prepareId = randomUUID();
  const prepareOut = await backend.execute(
    makeClaim('prepare', input, { taskId, stepId: prepareId }),
    AbortSignal.timeout(20_000),
  );
  const executeOut = await backend.execute(
    makeClaim('execute', input, {
      taskId,
      stepId: randomUUID(),
      upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
    }),
    AbortSignal.timeout(20_000),
  );
  return { prepareOut, executeOut, backend };
}

// ---------------------------------------------------------------------------
// 一、工作流规划与严格输入校验
// ---------------------------------------------------------------------------

test('工作流规划与严格输入校验：拒绝未登记点位、未知字段与自相矛盾的关键词', () => {
  const workflow = llmTournamentWorkflow();
  assert.equal(workflow.key, LLM_TOURNAMENT_WORKFLOW_ID);
  assert.equal(workflow.deliveryStep, 'verify');
  assert.deepEqual(
    planSteps(workflow.steps).map(step => [step.key, step.capability]),
    [
      ['prepare', 'local.llm-tournament.prepare'],
      ['execute', 'local.llm-tournament.execute'],
      ['verify', 'local.llm-tournament.verify'],
    ],
  );

  assert.equal(Check(llmTournamentInput, { prompt: PROMPT }), true);
  assert.equal(acceptsLlmTournamentInput({ prompt: PROMPT }), true);

  const parsed = parseLlmTournamentInput({ prompt: `  ${PROMPT}\r\n  ` });
  assert.equal(parsed.prompt, PROMPT);
  assert.equal(parsed.pointId, DEFAULT_TOURNAMENT_POINT_ID);
  assert.equal(parsed.policy.pointId, DEFAULT_TOURNAMENT_POINT_ID);
  assert.equal(parsed.maxTokens, 512);
  assert.equal(parsed.model, undefined);
  assert.match(parsed.inputSha256, /^[a-f0-9]{64}$/);
  assert.equal(parsed.policy.decisionDigest, resolvePointPolicy({ mode: 'medium', pointOverrides: {} }, DEFAULT_TOURNAMENT_POINT_ID).decisionDigest);

  const invalidCases: unknown[] = [
    null,
    'text',
    [],
    {},
    { prompt: '' },
    { prompt: '   ' },
    { prompt: 'a'.repeat(4001) },
    { prompt: 'ok', context: 'x'.repeat(8001) },
    { prompt: 'ok', pointId: 'aap.not-registered' },
    { prompt: 'ok', pointId: '   ' },
    { prompt: 'ok', concurrencyConfig: { mode: 'turbo' } },
    { prompt: 'ok', concurrencyConfig: { mode: 'low', custom: { defaultCandidates: 2 } } },
    { prompt: 'ok', runOverride: { candidates: 99 } },
    { prompt: 'ok', runOverride: { unknownField: true } },
    { prompt: 'ok', perspectives: [] },
    { prompt: 'ok', perspectives: ['  '] },
    { prompt: 'ok', perspectives: Array.from({ length: 33 }, (_, index) => `视角${index}`) },
    { prompt: 'ok', rubric: 'x'.repeat(2001) },
    { prompt: 'ok', minOutputChars: -1 },
    { prompt: 'ok', minOutputChars: 1.5 },
    { prompt: 'ok', requiredKeywords: ['x'.repeat(121)] },
    { prompt: 'ok', requiredKeywords: ['必须'], forbiddenKeywords: ['必须'] },
    { prompt: 'ok', forbiddenKeywords: ['违禁', '违禁'] },
    { prompt: 'ok', maxTokens: 15 },
    { prompt: 'ok', maxTokens: 2049 },
    { prompt: 'ok', model: '   ' },
    { prompt: 'ok', extra: true },
    { prompt: 'ok\0bad' },
  ];
  for (const sample of invalidCases) {
    assert.equal(acceptsLlmTournamentInput(sample), false, `应拒绝输入: ${JSON.stringify(sample)}`);
    assert.throws(() => parseLlmTournamentInput(sample));
  }
});

// ---------------------------------------------------------------------------
// 二、三档预设与点位覆写：多选一 / 多选二 / custom 多选三
// ---------------------------------------------------------------------------

test('low 档 + 点位覆写选出 1 个胜者，medium 档默认选出 2 个', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-tier-'));
  const upstream = await createMockUpstream(body => {
    if (isJudgeRequest(body)) return { status: 200, payload: honestJudge(candidateBlocks(body)) };
    return generationByPerspective({
      甲: '候选甲 质量9 覆盖发布检查与回滚方案。',
      乙: '候选乙 质量8 覆盖发布检查。',
      丙: '候选丙 质量7 覆盖回滚方案。',
      丁: '候选丁 质量6 覆盖发布检查。',
      戊: '候选戊 质量5 覆盖回滚方案。',
      己: '候选己 质量4 覆盖发布检查。',
    })(body);
  });
  const created: ProxySessionHandle[] = [];
  try {
    const capabilities = llmTournamentCapabilities({
      artifactDir,
      proxyFactory: async () => {
        const handle = await openProxy(upstream.url);
        created.push(handle);
        return handle;
      },
    });

    const lowInput: JsonObject = {
      prompt: PROMPT,
      perspectives: ['甲', '乙', '丙'],
      concurrencyConfig: {
        mode: 'low',
        pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { selectTopK: 1 } },
      },
    };
    const low = await runExecute(capabilities, lowInput);
    assert.equal(low.prepareOut.pointId, DEFAULT_TOURNAMENT_POINT_ID);
    assert.equal((low.prepareOut.policy as Record<string, unknown>).mode, 'low');
    assert.equal((low.prepareOut.policy as Record<string, unknown>).selectTopK, 1);
    assert.equal((low.prepareOut.policy as Record<string, unknown>).candidates, 3);
    assert.equal((low.prepareOut.policy as Record<string, unknown>).pairwiseSwap, false);
    const lowWinners = low.executeOut.winners as Array<Record<string, unknown>>;
    assert.equal(lowWinners.length, 1);
    assert.equal(lowWinners[0]?.perspective, '甲');
    assert.equal(low.executeOut.telemetryValid, true);
    // 只有 3 个候选、选出 1 个，交换位置关闭时每场只打一次正向裁判。
    const lowMatches = low.executeOut.matches as Array<Record<string, unknown>>;
    assert.equal(lowMatches.length, 3);
    for (const match of lowMatches) assert.equal(match.reverseWinner, undefined);

    const medium = await runExecute(capabilities, {
      prompt: PROMPT,
      perspectives: ['甲', '乙', '丙', '丁', '戊', '己'],
    });
    assert.equal((medium.prepareOut.policy as Record<string, unknown>).mode, 'medium');
    assert.equal((medium.prepareOut.policy as Record<string, unknown>).selectTopK, 2);
    const mediumWinners = medium.executeOut.winners as Array<Record<string, unknown>>;
    assert.equal(mediumWinners.length, 2);
    assert.deepEqual(mediumWinners.map(winner => winner.perspective), ['甲', '乙']);
    // 交换位置开启：每场都有正反两个方向的裁判结论。
    for (const match of medium.executeOut.matches as Array<Record<string, unknown>>) {
      assert.ok(match.reverseWinner === 'A' || match.reverseWinner === 'B' || match.reverseWinner === 'tie');
    }
    // 权威 usage 来自 Proxy 差值，逐次递增且总量自洽。
    const usage = medium.executeOut.usage as Record<string, number>;
    assert.equal(usage.totalTokens, usage.uncachedInputTokens + usage.cachedInputTokens + usage.outputTokens);
    assert.ok(usage.totalTokens > 0);
    assert.ok((medium.executeOut.effectiveCost as number) > 0);
    assert.equal(upstream.calls.length > 0, true);
  } finally {
    for (const handle of created) await handle.close().catch(() => undefined);
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('custom 模式：basePreset + 点位覆写 + 单次运行覆写三层叠加后选出 3 个胜者', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-custom-'));
  const upstream = await createMockUpstream(body => {
    if (isJudgeRequest(body)) return { status: 200, payload: honestJudge(candidateBlocks(body)) };
    return generationByPerspective({
      甲: '候选甲 质量9 完整方案。',
      乙: '候选乙 质量8 完整方案。',
      丙: '候选丙 质量7 完整方案。',
      丁: '候选丁 质量6 完整方案。',
    })(body);
  });
  try {
    const capabilities = llmTournamentCapabilities({
      artifactDir,
      proxyFactory: () => openProxy(upstream.url),
    });
    const { prepareOut, executeOut } = await runExecute(capabilities, {
      prompt: PROMPT,
      perspectives: ['甲', '乙', '丙', '丁'],
      concurrencyConfig: {
        mode: 'custom',
        basePreset: 'low',
        custom: { defaultCandidates: 4, pairwiseSwap: true },
        pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { candidates: 4 } },
      },
      // 单次运行覆写覆盖候选数之外的三格，且必须压过点位层。
      runOverride: { selectTopK: 3, maxParallelPerTask: 2 },
    });
    const policy = prepareOut.policy as Record<string, unknown>;
    assert.equal(policy.mode, 'custom');
    assert.equal(policy.candidates, 4);
    assert.equal(policy.selectTopK, 3);
    assert.equal(policy.pairwiseSwap, true);
    assert.equal(policy.effectiveConcurrency, 2);
    const winners = executeOut.winners as Array<Record<string, unknown>>;
    assert.equal(winners.length, 3);
    assert.deepEqual(winners.map(winner => winner.perspective), ['甲', '乙', '丙']);
    // 排名覆盖全部存活候选，且胜者 id 与排名前 3 一致。
    const rankings = executeOut.rankings as Array<Record<string, unknown>>;
    assert.equal(rankings.length, 4);
    assert.deepEqual(rankings.slice(0, 3).map(row => row.id), winners.map(winner => winner.id));
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 三、代理红线：非回环端点、缺失权威遥测一律 fail-closed
// ---------------------------------------------------------------------------
test('非回环端点、缺失 readTelemetry 与缺 usage 遥测一律 fail-closed', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-proxy-'));
  const upstream = await createMockUpstream(body => ({
    status: 200,
    payload: isJudgeRequest(body)
      ? honestJudge(candidateBlocks(body))
      : chatPayload('候选甲 质量9 输出。', null),
  }));
  try {
    const input: JsonObject = { prompt: PROMPT, perspectives: ['甲'], concurrencyConfig: { mode: 'low', pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { candidates: 1, selectTopK: 1 } } } };
    const taskId = randomUUID();
    const prepareId = randomUUID();

    // 1) 非回环端点：连 prepare 之后的 execute 直接拒绝。
    const remoteCaps = llmTournamentCapabilities({
      artifactDir,
      proxyEndpoint: 'https://api.example.com',
      sessionToken: 'token-abcdef',
      readTelemetry: () => {
        throw new Error('不应被调用');
      },
    });
    const remoteBackend = localBackend(remoteCaps);
    const remotePrepare = await remoteBackend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(10_000),
    );
    await assert.rejects(
      remoteBackend.execute(
        makeClaim('execute', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: remotePrepare } },
        }),
        AbortSignal.timeout(10_000),
      ),
      /非回环|回环上游|本机 HTTP 回环/,
    );

    // 2) 复用端点但缺 readTelemetry：拒绝无权威遥测放行。
    const noTelemetryCaps = llmTournamentCapabilities({
      artifactDir,
      proxyEndpoint: 'http://127.0.0.1:9',
      sessionToken: 'token-abcdef',
    });
    const noTelemetryBackend = localBackend(noTelemetryCaps);
    const noTelemetryPrepare = await noTelemetryBackend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(10_000),
    );
    await assert.rejects(
      noTelemetryBackend.execute(
        makeClaim('execute', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: noTelemetryPrepare } },
        }),
        AbortSignal.timeout(10_000),
      ),
      /readTelemetry|权威遥测/,
    );

    // 3) 上游省略 usage：Proxy telemetryValid=false，execute 拒绝放行且不落盘。
    const caps = llmTournamentCapabilities({
      artifactDir,
      proxyFactory: () => openProxy(upstream.url),
    });
    const backend = localBackend(caps);
    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(10_000),
    );
    await assert.rejects(
      backend.execute(
        makeClaim('execute', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
        }),
        AbortSignal.timeout(10_000),
      ),
      /权威遥测无效|usage|fail-closed/,
    );
    assert.deepEqual(await readdir(artifactDir), []);
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 四、确定性门禁：必备/违禁关键词与最小长度淘汰，存活不足直接失败
// ---------------------------------------------------------------------------

test('确定性门禁先做零成本硬过滤：关键词与长度淘汰写入 rejected，存活不足抛 insufficient_candidates', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-filter-'));
  const upstream = await createMockUpstream(body => {
    if (isJudgeRequest(body)) return { status: 200, payload: honestJudge(candidateBlocks(body)) };
    return generationByPerspective({
      甲: '候选甲 必须词 质量9 合格文本。',
      乙: '候选乙 违禁词 质量8 合格文本。',
      丙: '短',
    })(body);
  });
  const baseInput: JsonObject = {
    prompt: PROMPT,
    perspectives: ['甲', '乙', '丙'],
    concurrencyConfig: {
      mode: 'low',
      pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { candidates: 3, selectTopK: 1 } },
    },
    requiredKeywords: ['必须词'],
    forbiddenKeywords: ['违禁词'],
    minOutputChars: 6,
  };
  try {
    const caps = llmTournamentCapabilities({ artifactDir, proxyFactory: () => openProxy(upstream.url) });
    const { executeOut } = await runExecute(caps, baseInput);
    const rejected = executeOut.rejected as Array<Record<string, unknown>>;
    assert.equal(rejected.length, 2);
    const reasons = rejected.flatMap(item => item.reasons as string[]).join('\n');
    assert.match(reasons, /缺少必备关键词「必须词」/);
    assert.match(reasons, /出现违禁关键词「违禁词」/);
    assert.match(reasons, /小于下限 6/);
    const winners = executeOut.winners as Array<Record<string, unknown>>;
    assert.equal(winners.length, 1);
    assert.equal(winners[0]?.perspective, '甲');
    const stats = executeOut.stats as Record<string, number>;
    assert.equal(stats.generated, 3);
    assert.equal(stats.passedFilter, 1);
    assert.equal(stats.failedFilter, 2);

    // 全员被淘汰时绝不拿更少候选凑数。
    const emptyCaps = llmTournamentCapabilities({ artifactDir, proxyFactory: () => openProxy(upstream.url) });
    const backend = localBackend(emptyCaps);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const impossible: JsonObject = {
      ...baseInput,
      requiredKeywords: ['根本不存在'],
      perspectives: ['乙', '丙'],
      concurrencyConfig: {
        mode: 'low',
        pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { candidates: 2, selectTopK: 2 } },
      },
    };
    const prepareOut = await backend.execute(
      makeClaim('prepare', impossible, { taskId, stepId: prepareId }),
      AbortSignal.timeout(10_000),
    );
    await assert.rejects(
      backend.execute(
        makeClaim('execute', impossible, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
        }),
        AbortSignal.timeout(10_000),
      ),
      (error: unknown) => {
        assert.ok(error instanceof TournamentError);
        assert.equal(error.code, 'insufficient_candidates');
        return true;
      },
    );
    assert.deepEqual(await readdir(artifactDir), []);
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 五、交换位置 Pairwise：坏裁判的偏好被抓成偏置，诚实裁判选出真实胜者
// ---------------------------------------------------------------------------

test('交换位置 Pairwise：只会选第一位的坏裁判全部记 tie 并标偏置，诚实裁判选出真实胜者', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-swap-'));
  const texts = {
    甲: '候选甲 质量9 完整覆盖发布与回滚。',
    乙: '候选乙 质量8 覆盖发布与回滚。',
    丙: '候选丙 质量7 覆盖回滚。',
    丁: '候选丁 质量6 覆盖发布。',
  };
  let judgeKind: 'bad' | 'honest' = 'bad';
  const upstream = await createMockUpstream(body => {
    if (isJudgeRequest(body)) {
      const parts = candidateBlocks(body);
      return { status: 200, payload: judgeKind === 'bad' ? firstSlotJudge() : honestJudge(parts) };
    }
    return generationByPerspective(texts)(body);
  });
  const input: JsonObject = {
    prompt: PROMPT,
    perspectives: ['甲', '乙', '丙', '丁'],
    concurrencyConfig: {
      mode: 'custom',
      basePreset: 'medium',
      pointOverrides: {
        [DEFAULT_TOURNAMENT_POINT_ID]: { candidates: 4, selectTopK: 2, pairwiseSwap: true },
      },
    },
  };
  try {
    const caps = llmTournamentCapabilities({ artifactDir, proxyFactory: () => openProxy(upstream.url) });

    // 坏裁判：每个方向都选第一位，交换位置后两次指向不同候选 → 全部 tie + 偏置。
    const bad = await runExecute(caps, input);
    const badMatches = bad.executeOut.matches as Array<Record<string, unknown>>;
    assert.equal(badMatches.length, 6);
    for (const match of badMatches) {
      assert.equal(match.resolvedWinner, 'tie');
      assert.equal(match.positionBiasConflict, true);
      assert.equal(match.forwardWinner, 'A');
      assert.equal(match.reverseWinner, 'A');
    }
    for (const row of bad.executeOut.rankings as Array<Record<string, unknown>>) {
      assert.equal(row.wins, 0);
      assert.equal(row.ties, 3);
      assert.equal(row.positionBiasConflicts, 3);
    }
    // 没有可信胜场时按确定性分（文本长度）兜底，绝不凭空把「第一位」判成胜者。
    const badWinners = bad.executeOut.winners as Array<Record<string, unknown>>;
    assert.deepEqual(badWinners.map(winner => winner.perspective), ['甲', '乙']);

    // 诚实裁判：正向/反向都指向同一候选才计胜，偏置清零，真实胜者出线。
    judgeKind = 'honest';
    const honest = await runExecute(caps, input);
    const honestMatches = honest.executeOut.matches as Array<Record<string, unknown>>;
    assert.ok(honestMatches.length > 0);
    for (const match of honestMatches) {
      assert.equal(match.positionBiasConflict, false, '诚实裁判不应被判为位置偏置');
    }
    const honestWinners = honest.executeOut.winners as Array<Record<string, unknown>>;
    assert.deepEqual(honestWinners.map(winner => winner.perspective), ['甲', '乙']);
    const top = (honest.executeOut.rankings as Array<Record<string, unknown>>)[0];
    assert.equal(top?.wins, 3);
    assert.equal(top?.deterministicScore, texts['甲'].length);
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

// ---------------------------------------------------------------------------
// 六、端到端 prepare -> execute -> verify：原子落盘、SHA 校验与幂等复用
// ---------------------------------------------------------------------------

test('prepare -> execute -> verify：原子落盘 JSON 产物、SHA 校验、同内容幂等且异内容拒覆', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-tournament-e2e-'));
  const devArchiveRoot = await mkdtemp(join(tmpdir(), 'aap-tournament-archive-'));
  const devSecret = 'internal-tenant-secret-tournament-xyz';
  const upstream = await createMockUpstream(body => {
    if (isJudgeRequest(body)) return { status: 200, payload: honestJudge(candidateBlocks(body)) };
    return generationByPerspective({
      甲: '候选甲 质量9 覆盖发布检查、回滚与验收。',
      乙: '候选乙 质量7 覆盖发布检查。',
      丙: '候选丙 质量6 覆盖回滚。',
    })(body);
  });
  try {
    const caps = llmTournamentCapabilities({
      artifactDir,
      devArchiveRoot,
      archiveSecrets: [devSecret],
      now: () => '2026-11-24T02:00:00.000Z',
      proxyFactory: () => openProxy(upstream.url),
    });
    const backend = localBackend(caps);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const executeId = randomUUID();
    const verifyId = randomUUID();
    const input: JsonObject = {
      prompt: `${PROMPT} 连接串 postgres://aap:topSecretPass@127.0.0.1:5432/aap，内部口令 ${devSecret}。`,
      perspectives: ['甲', '乙', '丙'],
      concurrencyConfig: {
        mode: 'low',
        pointOverrides: { [DEFAULT_TOURNAMENT_POINT_ID]: { selectTopK: 1 } },
      },
    };
    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(20_000),
    );
    const executeOut = await backend.execute(
      makeClaim('execute', input, {
        taskId,
        stepId: executeId,
        upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
      }),
      AbortSignal.timeout(20_000),
    );
    const verifyUpstreams: Claim['upstreams'] = {
      prepare: { stepId: prepareId, output: prepareOut },
      execute: { stepId: executeId, output: executeOut },
    };
    const verifyOut = await backend.execute(
      makeClaim('verify', input, { taskId, stepId: verifyId, upstreams: verifyUpstreams }),
      AbortSignal.timeout(10_000),
    );
    assert.equal(verifyOut.artifactId, verifyId);
    assert.equal(verifyOut.winnerCount, 1);
    assert.equal(verifyOut.inputSha256, prepareOut.inputSha256);
    assert.equal(verifyOut.decisionDigest, prepareOut.decisionDigest);
    assert.equal(verifyOut.winnersSha256, executeOut.winnersSha256);
    assert.equal(verifyOut.telemetryValid, true);

    const artifactPath = join(artifactDir, artifactName(verifyId, 'json'));
    const diskSha = await fileSha256(artifactPath);
    assert.equal(verifyOut.sha256, diskSha);
    assert.equal(verifyOut.bytes, (await stat(artifactPath)).size);

    const diskText = await readFile(artifactPath, 'utf8');
    assert.equal(diskText.includes(UPSTREAM_KEY), false);
    assert.equal(diskText.includes('topSecretPass'), false);
    const diskJson = JSON.parse(diskText) as Record<string, unknown>;
    assert.equal(diskJson.schema, 'llm-tournament-v1');
    assert.equal(diskJson.pointId, DEFAULT_TOURNAMENT_POINT_ID);
    assert.equal(diskJson.inputSha256, prepareOut.inputSha256);
    assert.equal(diskJson.decisionDigest, prepareOut.decisionDigest);
    assert.equal(diskJson.winnersSha256, executeOut.winnersSha256);
    assert.equal(diskJson.telemetryValid, true);
    assert.deepEqual(diskJson.policy, prepareOut.policy);
    assert.equal((diskJson.winners as unknown[]).length, 1);

    // 同内容幂等重放：同一 stepId 不重写文件，哈希一致。
    const replay = await backend.execute(
      makeClaim('verify', input, { taskId, stepId: verifyId, upstreams: verifyUpstreams }),
      AbortSignal.timeout(10_000),
    );
    assert.equal(replay.sha256, verifyOut.sha256);
    assert.equal(replay.bytes, verifyOut.bytes);
    assert.deepEqual(await readdir(artifactDir), [`${verifyId}.json`]);

    // 篡改胜者文本后 SHA 复核必须失败，且磁盘原文件不被覆盖。
    const tampered: JsonObject = {
      ...executeOut,
      winners: (executeOut.winners as JsonObject[]).map((winner, index) => (
        index === 0 ? { ...winner, text: '被篡改的胜者文本' } : winner
      )),
    };
    await assert.rejects(
      backend.execute(
        makeClaim('verify', input, {
          taskId,
          stepId: verifyId,
          upstreams: {
            prepare: { stepId: prepareId, output: prepareOut },
            execute: { stepId: executeId, output: tampered },
          },
        }),
        AbortSignal.timeout(10_000),
      ),
      /SHA-256|胜者/,
    );
    assert.equal(await fileSha256(artifactPath), diskSha);

    // execute 回执缺失 telemetryValid=true 时 verify 拒绝验收。
    const forged: JsonObject = { ...executeOut, telemetryValid: false };
    await assert.rejects(
      backend.execute(
        makeClaim('verify', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: {
            prepare: { stepId: prepareId, output: prepareOut },
            execute: { stepId: executeId, output: forged },
          },
        }),
        AbortSignal.timeout(10_000),
      ),
      /验收失败/,
    );

    // Dev Archive 只写 dev/ 分舱，且脱敏后才回流。
    assert.deepEqual(await readdir(devArchiveRoot), ['dev']);
    await assert.rejects(stat(join(devArchiveRoot, '_restricted')), /ENOENT/);
    await assert.rejects(stat(join(devArchiveRoot, 'summaries')), /ENOENT/);
    const devFiles = await readdir(join(devArchiveRoot, 'dev'));
    assert.equal(devFiles.length, 1);
    const traceText = await readFile(join(devArchiveRoot, 'dev', devFiles[0]!), 'utf8');
    const traceJson = JSON.parse(traceText) as Record<string, unknown>;
    assert.equal(traceJson.workflow, LLM_TOURNAMENT_WORKFLOW_ID);
    assert.equal(traceJson.telemetryValid, true);
    assert.equal(traceJson.at, '2026-11-24T02:00:00.000Z');
    assert.equal(traceJson.inputSha256, prepareOut.inputSha256);
    assert.equal(traceText.includes(UPSTREAM_KEY), false);
    assert.equal(traceText.includes(devSecret), false);
    assert.ok(traceText.includes('[REDACTED]'));
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
    await rm(devArchiveRoot, { recursive: true, force: true });
  }
});
