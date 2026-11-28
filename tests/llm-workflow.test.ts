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
  DEFAULT_LLM_BRIEF_MODEL,
  LLM_BRIEF_WORKFLOW_ID,
  acceptsLlmBriefInput,
  exportSanitizedBusinessTrace,
  llmBriefCapabilities,
  llmBriefInput,
  llmBriefWorkflow,
  parseLlmBriefInput,
} from '../src/local/llm-workflow.ts';
import { createTcbLlmProxy, type LlmProxyConfig, type ProxySessionHandle } from '../src/execution/llm-proxy.ts';
import { Check } from 'typebox/value';

const UPSTREAM_KEY = 'sk-host-tcb-only-never-leak-9876543210';
const MODEL = DEFAULT_LLM_BRIEF_MODEL;

interface MockUpstreamCall {
  readonly url: string;
  readonly method: string;
  readonly headers: IncomingMessage['headers'];
  readonly body: Record<string, unknown>;
}

interface MockUpstream {
  readonly url: string;
  readonly calls: MockUpstreamCall[];
  close(): Promise<void>;
}

async function createMockUpstream(
  answer: (body: Record<string, unknown>, callIndex: number) => { status: number; payload: unknown },
): Promise<MockUpstream> {
  const calls: MockUpstreamCall[] = [];
  const server: Server = createServer(async (request: IncomingMessage, response: ServerResponse) => {
    const chunks: Buffer[] = [];
    for await (const chunk of request) chunks.push(chunk as Buffer);
    const raw = Buffer.concat(chunks).toString('utf8');
    const parsed = raw ? JSON.parse(raw) as Record<string, unknown> : {};
    const index = calls.length;
    calls.push({
      url: request.url ?? '/',
      method: request.method ?? 'POST',
      headers: request.headers,
      body: parsed,
    });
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
  const workflow = llmBriefWorkflow();
  const planned = planSteps(workflow.steps).find(item => item.key === stepKey);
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

async function openProxy(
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

test('llm-brief 输入校验与工作流规划：拒绝非法参数、接受合法输入', () => {
  const workflow = llmBriefWorkflow();
  assert.equal(workflow.key, LLM_BRIEF_WORKFLOW_ID);
  assert.equal(workflow.deliveryStep, 'verify');
  const planned = planSteps(workflow.steps);
  assert.deepEqual(
    planned.map(step => [step.key, step.capability]),
    [
      ['prepare', 'local.llm-brief.prepare'],
      ['execute', 'local.llm-brief.execute'],
      ['verify', 'local.llm-brief.verify'],
    ],
  );
  assert.equal(planned.at(-1)?.key, workflow.deliveryStep);

  // 合法输入
  assert.equal(Check(llmBriefInput, { prompt: '请总结本次发布风险。' }), true);
  assert.equal(acceptsLlmBriefInput({ prompt: '请总结本次发布风险。' }), true);
  assert.equal(
    acceptsLlmBriefInput({
      prompt: '总结变更',
      context: '上下文摘要',
      maxTokens: 256,
      model: MODEL,
    }),
    true,
  );
  assert.equal(acceptsLlmBriefInput({ prompt: 'ok', context: '', maxTokens: 16 }), true);
  assert.equal(acceptsLlmBriefInput({ prompt: 'ok', maxTokens: 2048 }), true);

  const parsed = parseLlmBriefInput({
    prompt: '  总结要点\r\n第二行  ',
    context: '  参考背景  ',
    maxTokens: 128,
    model: ` ${MODEL} `,
  });
  assert.equal(parsed.prompt, '总结要点\n第二行');
  assert.equal(parsed.context, '参考背景');
  assert.equal(parsed.maxTokens, 128);
  assert.equal(parsed.model, MODEL);
  assert.match(parsed.inputSha256, /^[a-f0-9]{64}$/);

  // 拒绝空/空白 prompt、超长 prompt/context、非法 maxTokens、空白 model、未知字段
  const invalidCases: unknown[] = [
    null,
    'text',
    {},
    { prompt: '' },
    { prompt: '   \n\t  ' },
    { prompt: 'a'.repeat(4001) },
    { prompt: 'ok', context: 'x'.repeat(8001) },
    { prompt: 'ok', maxTokens: 15 },
    { prompt: 'ok', maxTokens: 2049 },
    { prompt: 'ok', maxTokens: 128.5 },
    { prompt: 'ok', maxTokens: '256' },
    { prompt: 'ok', model: '' },
    { prompt: 'ok', model: '   ' },
    { prompt: 'ok', model: 'm'.repeat(121) },
    { prompt: 'ok', extra: true },
    { prompt: 'ok\0bad' },
  ];
  for (const sample of invalidCases) {
    assert.equal(acceptsLlmBriefInput(sample), false, `应拒绝输入: ${JSON.stringify(sample)}`);
    assert.throws(() => parseLlmBriefInput(sample));
  }
});

test('正常端到端步骤链（prepare -> execute -> verify）：经真实 TCB Proxy 计量、原子落盘且同内容幂等/异内容拒覆', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-llm-brief-e2e-'));
  const createdProxies: ProxySessionHandle[] = [];
  const upstream = await createMockUpstream(() => ({
    status: 200,
    payload: {
      id: 'chatcmpl-v10c-1',
      model: MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content: '1. 业务侧试点工作流已走通 TCB Proxy。\n2. 权威 usage 与原子产物校验完成。',
          },
          finish_reason: 'stop',
        },
      ],
      usage: {
        prompt_tokens: 1000,
        completion_tokens: 500,
        prompt_tokens_details: { cached_tokens: 400 },
      },
    },
  }));

  try {
    const capabilities = llmBriefCapabilities({
      artifactDir,
      proxyFactory: async () => {
        const handle = await openProxy(upstream.url);
        createdProxies.push(handle);
        return handle;
      },
    });
    const backend = localBackend(capabilities);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const executeId = randomUUID();
    const verifyId = randomUUID();
    const input: JsonObject = {
      prompt: '请给出 v10c 试点工作流的简明验收摘要。',
      context: '包含本地代理遥测、原子产物写入和幂等保护。',
      maxTokens: 320,
      model: MODEL,
    };

    // 1. prepare
    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(5000),
    );
    assert.equal(prepareOut.truncated, false);
    assert.equal(prepareOut.model, MODEL);
    assert.match(String(prepareOut.inputSha256), /^[a-f0-9]{64}$/);

    // 2. execute（经真实 createTcbLlmProxy）
    const executeOut = await backend.execute(
      makeClaim('execute', input, {
        taskId,
        stepId: executeId,
        upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
      }),
      AbortSignal.timeout(5000),
    );

    // 上游收到了由 Proxy 注入的真实上游凭据，而非沙箱/任务侧明文
    assert.equal(upstream.calls.length, 1);
    const upstreamCall = upstream.calls[0];
    assert.ok(upstreamCall);
    assert.equal(upstreamCall.url, '/v1/chat/completions');
    assert.equal(upstreamCall.headers.authorization, `Bearer ${UPSTREAM_KEY}`);
    assert.equal(upstreamCall.body.model, MODEL);
    assert.equal(upstreamCall.body.max_tokens, 320);

    // 一次性代理会话在 finally 中已自动关闭并吊销
    assert.equal(createdProxies.length, 1);
    assert.equal(createdProxies[0]?.telemetry().revoked, true);

    // 权威 usage 计量精确：600*1 + 400*0.2 + 500*4 = 2680
    assert.equal(executeOut.telemetryValid, true);
    assert.equal(executeOut.model, MODEL);
    assert.equal(executeOut.effectiveCost, 2680);
    assert.ok(typeof executeOut.latencyMs === 'number' && executeOut.latencyMs >= 0);
    assert.deepEqual(executeOut.usage, {
      uncachedInputTokens: 600,
      cachedInputTokens: 400,
      outputTokens: 500,
      totalTokens: 1500,
    });

    // 3. verify（原子落盘 JSON 产物 + SHA-256 校验）
    const verifyUpstreams: Claim['upstreams'] = {
      prepare: { stepId: prepareId, output: prepareOut },
      execute: { stepId: executeId, output: executeOut },
    };
    const verifyOut = await backend.execute(
      makeClaim('verify', input, { taskId, stepId: verifyId, upstreams: verifyUpstreams }),
      AbortSignal.timeout(5000),
    );
    assert.equal(verifyOut.artifactId, verifyId);
    assert.equal(verifyOut.model, MODEL);
    assert.equal(verifyOut.effectiveCost, 2680);
    assert.equal(verifyOut.inputSha256, prepareOut.inputSha256);
    assert.equal(verifyOut.telemetryValid, true);

    const artifactPath = join(artifactDir, artifactName(verifyId, 'json'));
    const diskSha = await fileSha256(artifactPath);
    const diskBytes = (await stat(artifactPath)).size;
    assert.equal(verifyOut.sha256, diskSha);
    assert.equal(verifyOut.bytes, diskBytes);

    const diskText = await readFile(artifactPath, 'utf8');
    assert.ok(!diskText.includes(UPSTREAM_KEY));
    const diskJson = JSON.parse(diskText) as Record<string, unknown>;
    assert.equal(diskJson.schema, 'llm-brief-v1');
    assert.equal(diskJson.telemetryValid, true);
    assert.equal(diskJson.effectiveCost, 2680);
    assert.equal(diskJson.inputSha256, prepareOut.inputSha256);

    // 同内容幂等重放成功且哈希一致
    const replayOut = await backend.execute(
      makeClaim('verify', input, { taskId, stepId: verifyId, upstreams: verifyUpstreams }),
      AbortSignal.timeout(5000),
    );
    assert.equal(replayOut.sha256, verifyOut.sha256);
    assert.equal(replayOut.bytes, verifyOut.bytes);

    // 异内容拒绝覆盖已存在的交付产物
    const alteredExecuteOut: JsonObject = {
      ...executeOut,
      content: '被篡改的不同摘要内容',
    };
    await assert.rejects(
      backend.execute(
        makeClaim('verify', input, {
          taskId,
          stepId: verifyId,
          upstreams: {
            prepare: { stepId: prepareId, output: prepareOut },
            execute: { stepId: executeId, output: alteredExecuteOut },
          },
        }),
        AbortSignal.timeout(5000),
      ),
      /内容不同/,
    );
    // 确认原磁盘文件完好未变
    assert.equal(await fileSha256(artifactPath), diskSha);
  } finally {
    for (const handle of createdProxies) await handle.close().catch(() => undefined);
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('遥测缺失 fail-closed：上游 200 但省略 usage 时 execute 拒绝放行，且 verify 拒绝无效遥测回执', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-llm-brief-failclosed-'));
  const upstream = await createMockUpstream(() => ({
    status: 200,
    payload: {
      id: 'chatcmpl-no-usage',
      model: MODEL,
      choices: [
        {
          index: 0,
          message: { role: 'assistant', content: '看似成功但缺失权威 usage 的输出' },
          finish_reason: 'stop',
        },
      ],
      // 故意省略 usage，触发 TCB Proxy telemetryValid = false
    },
  }));

  const observedProxies: ProxySessionHandle[] = [];
  try {
    const capabilities = llmBriefCapabilities({
      artifactDir,
      proxyFactory: async () => {
        const handle = await openProxy(upstream.url);
        observedProxies.push(handle);
        return handle;
      },
    });
    const backend = localBackend(capabilities);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const input: JsonObject = { prompt: '验证缺少 usage 时的 fail-closed 行为。' };

    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(5000),
    );

    await assert.rejects(
      backend.execute(
        makeClaim('execute', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
        }),
        AbortSignal.timeout(5000),
      ),
      /权威遥测无效|usage|fail-closed/,
    );
    const observedProxy = observedProxies[0];
    assert.ok(observedProxy);
    assert.equal(observedProxy.telemetry().telemetryValid, false);
    assert.equal(observedProxy.telemetry().revoked, true);

    // verify 亦拒绝任何 telemetryValid !== true 的伪造上游回执
    await assert.rejects(
      backend.execute(
        makeClaim('verify', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: {
            prepare: { stepId: prepareId, output: prepareOut },
            execute: {
              stepId: randomUUID(),
              output: {
                content: '伪造的零成本结果',
                model: MODEL,
                usage: {
                  uncachedInputTokens: 0,
                  cachedInputTokens: 0,
                  outputTokens: 0,
                  totalTokens: 0,
                },
                effectiveCost: 0,
                telemetryValid: false,
                latencyMs: 1,
              },
            },
          },
        }),
        AbortSignal.timeout(5000),
      ),
      /telemetryValid|验收失败/,
    );

    // 确认未产出任何交付文件
    assert.deepEqual(await readdir(artifactDir), []);
  } finally {
    for (const handle of observedProxies) await handle.close().catch(() => undefined);
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('预算熔断拦截：Proxy 预算不足返回 429 时 execute 明确失败，绝不生成交付产物', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-llm-brief-budget-'));
  const upstream = await createMockUpstream(() => ({
    status: 200,
    payload: {
      id: 'chatcmpl-budget',
      model: MODEL,
      choices: [{ index: 0, message: { role: 'assistant', content: '不应被产出' } }],
      usage: { prompt_tokens: 100, completion_tokens: 50 },
    },
  }));

  const reusedProxy = await openProxy(upstream.url, { maxEffectiveCost: 0 });
  try {
    const capabilities = llmBriefCapabilities({
      artifactDir,
      proxyEndpoint: reusedProxy.url,
      sessionToken: reusedProxy.sessionToken,
      readTelemetry: () => reusedProxy.telemetry(),
    });
    const backend = localBackend(capabilities);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const input: JsonObject = { prompt: '预算耗尽时应立即熔断。' };

    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(5000),
    );

    await assert.rejects(
      backend.execute(
        makeClaim('execute', input, {
          taskId,
          stepId: randomUUID(),
          upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
        }),
        AbortSignal.timeout(5000),
      ),
      /429|预算熔断|budget_exceeded/,
    );

    assert.equal(reusedProxy.telemetry().budgetExceeded, true);
    assert.equal(upstream.calls.length, 0);
    assert.deepEqual(await readdir(artifactDir), []);
  } finally {
    await reusedProxy.close();
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
  }
});

test('脱敏 Dev Trace 回流：彻底脱敏 sk-/Bearer/postgres:// 与自定义密钥，且严格只写入 dev/ 分舱', async () => {
  const artifactDir = await mkdtemp(join(tmpdir(), 'aap-llm-brief-art-'));
  const devArchiveRoot = await mkdtemp(join(tmpdir(), 'aap-llm-brief-archive-'));

  const secretSkLong = 'sk-proj-sensitiveKeyValue99887766';
  const secretSkShort = 'sk-short99';
  const secretBearer = 'Bearer eyJhbGciOiJIUzI1NiJ9.superSecretPayload.signature123';
  const secretPg = 'postgres://aap_admin:topSecretPass@127.0.0.1:5432/aap_prod';
  const customSecret = 'internal-tenant-secret-xyz789';

  const upstream = await createMockUpstream(() => ({
    status: 200,
    payload: {
      id: 'chatcmpl-trace-1',
      model: MODEL,
      choices: [
        {
          index: 0,
          message: {
            role: 'assistant',
            content:
              `诊断结论：上游日志含 ${secretSkLong}、${secretSkShort}、${secretBearer}、` +
              `数据库 ${secretPg} 与内部口令 ${customSecret}。`,
          },
          finish_reason: 'stop',
        },
      ],
      usage: { prompt_tokens: 120, completion_tokens: 40 },
    },
  }));

  try {
    const capabilities = llmBriefCapabilities({
      artifactDir,
      devArchiveRoot,
      archiveSecrets: [customSecret],
      now: () => '2026-11-21T18:30:00.000Z',
      proxyFactory: () => openProxy(upstream.url),
    });
    const backend = localBackend(capabilities);
    const taskId = randomUUID();
    const prepareId = randomUUID();
    const executeId = randomUUID();
    const verifyId = randomUUID();
    const input: JsonObject = {
      prompt: `请分析连接失败：${secretPg} 与凭据 ${secretBearer}`,
      context: `错误片段包含 ${secretSkLong} 及 ${customSecret}`,
    };

    const prepareOut = await backend.execute(
      makeClaim('prepare', input, { taskId, stepId: prepareId }),
      AbortSignal.timeout(5000),
    );
    const executeOut = await backend.execute(
      makeClaim('execute', input, {
        taskId,
        stepId: executeId,
        upstreams: { prepare: { stepId: prepareId, output: prepareOut } },
      }),
      AbortSignal.timeout(5000),
    );
    const verifyOut = await backend.execute(
      makeClaim('verify', input, {
        taskId,
        stepId: verifyId,
        upstreams: {
          prepare: { stepId: prepareId, output: prepareOut },
          execute: { stepId: executeId, output: executeOut },
        },
      }),
      AbortSignal.timeout(5000),
    );
    assert.equal(verifyOut.telemetryValid, true);

    // 同样验证直接调用 exportSanitizedBusinessTrace 导出失败 Trace 也会彻底脱敏
    const failedTracePath = await exportSanitizedBusinessTrace(devArchiveRoot, {
      runId: 'biz-failed-sample',
      taskId,
      version: 1,
      stepId: executeId,
      status: 'failed',
      model: MODEL,
      inputSha256: String(prepareOut.inputSha256),
      error: `proxy failed with ${secretSkLong} and ${secretBearer} against ${secretPg}`,
      telemetryValid: false,
      secrets: [customSecret],
    });

    // 仅存在 dev/ 分舱，绝不触碰 _restricted/ 或 summaries/
    const rootEntries = await readdir(devArchiveRoot);
    assert.deepEqual(rootEntries, ['dev']);
    await assert.rejects(stat(join(devArchiveRoot, '_restricted')), /ENOENT/);
    await assert.rejects(stat(join(devArchiveRoot, 'summaries')), /ENOENT/);

    const devFiles = (await readdir(join(devArchiveRoot, 'dev'))).sort();
    assert.equal(devFiles.length, 2);

    for (const fileName of devFiles) {
      const content = await readFile(join(devArchiveRoot, 'dev', fileName), 'utf8');
      for (const forbidden of [
        secretSkLong,
        secretSkShort,
        secretBearer,
        'superSecretPayload',
        secretPg,
        'topSecretPass',
        customSecret,
        UPSTREAM_KEY,
      ]) {
        assert.equal(content.includes(forbidden), false, `Dev Trace 不得泄漏敏感片段: ${forbidden}`);
      }
      assert.ok(content.includes('[REDACTED]'));
    }

    const failedRaw = await readFile(failedTracePath, 'utf8');
    const failedParsed = JSON.parse(failedRaw) as Record<string, unknown>;
    assert.equal(failedParsed.status, 'failed');
    assert.equal(failedParsed.workflow, LLM_BRIEF_WORKFLOW_ID);
    assert.equal(failedParsed.telemetryValid, false);
  } finally {
    await upstream.close();
    await rm(artifactDir, { recursive: true, force: true });
    await rm(devArchiveRoot, { recursive: true, force: true });
  }
});
