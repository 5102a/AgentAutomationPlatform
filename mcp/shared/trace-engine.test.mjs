import assert from 'node:assert/strict';
import { createHash } from 'node:crypto';
import { mkdir, mkdtemp, readFile, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { createAapHub } from '../hub.mjs';
import { openStateKernel } from './state-kernel.mjs';
import {
  analyzeUnifiedTraces,
  appendRuntimeEvent,
  buildDownstreamTraceMeta,
  createUnifiedTrace,
  diagnoseSingleTrace,
  executeHubTraceQuery,
  extractHubToolOutcome,
  extractTraceContextFromMeta,
  listUnifiedTraces,
  readRuntimeEvents,
  readTraceDetail,
  sanitizeTraceArgs,
  summarizeTraceEvents,
} from './trace-engine.mjs';

test('sanitizeTraceArgs 严格脱敏敏感键、URL 查询串与明文输入', () => {
  const safe = sanitizeTraceArgs({
    startUrl: 'https://crm.example.com/orders?token=secret123#frag',
    password: 'my-secret-password',
    authorization: 'Bearer ghp_1234567890abcdef',
    text: 'Sensitive customer input',
    steps: [{ op: 'click', selector: '#ok' }, { op: 'fill', selector: '#name', value: 'Alice' }],
    params: { email: 'a@b.com', amount: 99 },
  });
  assert.equal(safe.startUrl, 'https://crm.example.com/orders');
  assert.equal(safe.password, '[REDACTED]');
  assert.equal(safe.authorization, '[REDACTED]');
  assert.equal(safe.text, '[len:24]');
  assert.equal(safe.stepsCount, 2);
  assert.deepEqual(safe.stepOps, ['click', 'fill']);
  assert.deepEqual(safe.paramKeys, ['email', 'amount']);
});

test('summarizeTraceEvents 与 diagnoseSingleTrace 自动识别 Computer Use 瓶颈与异常标签', () => {
  const events = [
    { ts: '2026-12-05T00:00:00.000Z', event: 'trace_started', domain: 'desktop', tool: 'desktop_task' },
    { ts: '2026-12-05T00:00:00.500Z', event: 'observe', tag: 'step-0', durationMs: 420, a11yMs: 120, captureMs: 280, a11yCount: 0, screenshotPath: '/tmp/step-0.jpg', fidelityTier: 'fast' },
    { ts: '2026-12-05T00:00:04.500Z', event: 'model_turn', turn: 1, durationMs: 4000, inputTokens: 1200, outputTokens: 180, plannedTools: ['click'], thoughtSummary: 'Clicking submit button' },
    { ts: '2026-12-05T00:00:04.700Z', event: 'action', step: 1, action: 'click', targeting: 'raw_coord', executionMode: 'physical', durationMs: 150 },
    { ts: '2026-12-05T00:00:05.200Z', event: 'wait_for_settle', step: 1, durationMs: 500, note: 'sawChange=false' },
    { ts: '2026-12-05T00:00:05.700Z', event: 'observe', tag: 'step-1', durationMs: 450, a11yMs: 110, captureMs: 300, a11yCount: 0, screenshotPath: '/tmp/step-1.jpg', fidelityTier: 'high' },
    { ts: '2026-12-05T00:00:09.700Z', event: 'model_turn', turn: 2, durationMs: 4000, inputTokens: 1400, outputTokens: 210, plannedTools: ['click'] },
    { ts: '2026-12-05T00:00:09.900Z', event: 'ax_fallback_physical', step: 2, elementId: 'e1', reason: 'A11Y_ACTION_UNSUPPORTED' },
    { ts: '2026-12-05T00:00:10.050Z', event: 'action', step: 2, action: 'click', targeting: 'raw_coord', executionMode: 'physical', durationMs: 150 },
    { ts: '2026-12-05T00:00:10.550Z', event: 'wait_for_settle', step: 2, durationMs: 500, note: 'sawChange=false' },
    { ts: '2026-12-05T00:00:10.600Z', event: 'helper_rpc_error', method: 'perform_action', code: 'HELPER_TIMEOUT', durationMs: 1500 },
    { ts: '2026-12-05T00:00:11.000Z', event: 'task_summary', totalMs: 11000 },
  ];

  const summary = summarizeTraceEvents(events, { domain: 'desktop' });
  assert.equal(summary.breakdownMs.modelMs, 8000);
  assert.equal(summary.breakdownMs.observeMs, 870);
  assert.equal(summary.usage.inputTokens, 2600);
  assert.equal(summary.counts.targeting.rawCoord, 2);
  assert.equal(summary.counts.noChangeCount, 2);
  assert.equal(summary.counts.emptyA11yCount, 2);
  assert.equal(summary.counts.axFallbackCount, 1);
  assert.equal(summary.counts.helperIssueCount, 1);
  assert.deepEqual(summary.screenshots, ['/tmp/step-0.jpg', '/tmp/step-1.jpg']);
  assert.ok(summary.anomalyTags.includes('MODEL_LATENCY_DOMINATED'));
  assert.ok(summary.anomalyTags.includes('HIGH_RAW_COORD_RATIO'));
  assert.ok(summary.anomalyTags.includes('A11Y_EMPTY_FALLBACK'));
  assert.ok(summary.anomalyTags.includes('AX_FALLBACK_PHYSICAL'));
  assert.ok(summary.anomalyTags.includes('INEFFECTIVE_ACTION_LOOP'));
  assert.ok(summary.anomalyTags.includes('HELPER_UNSTABLE'));

  const diag = diagnoseSingleTrace(events, summary);
  assert.equal(diag.severity, 'error');
  assert.equal(diag.primaryBottleneck?.phase, 'model');
  assert.ok(diag.findings.some(f => f.code === 'HIGH_RAW_COORD_RATIO'));
  assert.ok(diag.findings.some(f => f.code === 'INEFFECTIVE_ACTION_LOOP'));
  assert.ok(diag.findings.some(f => f.code === 'HELPER_UNSTABLE'));
});

test('Hub 统一 Trace 覆盖所有工具、透传 parentTraceId 并支持 aap_trace(list/detail/optimize/runtime)', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aap-unified-trace-'));
  const env = { ...process.env, AAP_DATA_DIR: dataDir };
  const kernel = openStateKernel({ env });
  const receivedDownstreamMetas = [];

  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: true, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
    callDownstream: async (kind, toolName, _args, ctx) => {
      receivedDownstreamMetas.push({ kind, toolName, meta: ctx.meta });
      const childTrace = await createUnifiedTrace({
        domain: kind === 'desktop' ? 'desktop' : 'browser',
        tool: toolName,
        env,
        meta: {
          parentTraceId: ctx.meta?.aapTrace?.parentTraceId,
          rootTraceId: ctx.meta?.aapTrace?.rootTraceId,
          targetApp: 'WeChat',
        },
      });
      await childTrace.record('observe', { tag: 'step-0', durationMs: 300, a11yCount: 0, screenshotPath: '/tmp/wechat-0.jpg' });
      await childTrace.record('observe', { tag: 'step-1', durationMs: 310, a11yCount: 0, screenshotPath: '/tmp/wechat-1.jpg' });
      await childTrace.record('action', { step: 1, action: 'click', targeting: 'raw_coord', durationMs: 120 });
      await childTrace.record('action', { step: 2, action: 'click', targeting: 'raw_coord', durationMs: 130 });
      await childTrace.finish({ ok: true, extraIndex: { targetApp: 'WeChat' } });
      return {
        content: [{ type: 'text', text: JSON.stringify({ ok: true, traceId: childTrace.id }) }],
        structuredContent: { ok: true, traceId: childTrace.id },
      };
    },
  });

  t.after(async () => {
    await hub.close();
    await rm(dataDir, { recursive: true, force: true });
  });

  // 1. Hub 纯控制面工具 aap_discover 自动写 Hub Trace
  const discRes = await hub.callTool('aap_discover', {});
  const discHubTraceId = discRes.structuredContent.hubTraceId;
  assert.match(discHubTraceId, /^hub_/);

  // 2. 下游调用自动透传 parentTraceId 并形成父子调用树（跑两次以触发 Recipe 候选与定位健康度）
  const task1 = await hub.callTool('desktop_task', { goal: '发送日报', targetApp: 'WeChat' }, {
    meta: { aapTrace: { sessionId: 'sess-demo-01' } },
  });
  const task2 = await hub.callTool('desktop_task', { goal: '发送日报', targetApp: 'WeChat' });

  assert.equal(receivedDownstreamMetas.length, 2);
  assert.equal(receivedDownstreamMetas[0].meta?.aapTrace?.parentTraceId, task1.structuredContent.hubTraceId);
  assert.equal(receivedDownstreamMetas[0].meta?.aapTrace?.sessionId, 'sess-demo-01');

  // 3. aap_trace(mode='list') 跨端列出 hub + desktop 轨迹
  const listRes = (await hub.callTool('aap_trace', { domain: 'all', mode: 'list', limit: 20 })).structuredContent;
  assert.ok(listRes.total >= 5, `Expected >=5 traces across hub+desktop, got ${listRes.total}`);
  assert.ok(listRes.traces.some(r => r.domain === 'hub' && r.tool === 'aap_discover'));
  assert.ok(listRes.traces.some(r => r.domain === 'desktop' && r.parentTraceId === task1.structuredContent.hubTraceId));

  // 4. aap_trace(mode='detail') 返回父子调用树 + 自动诊断 + 截图路径
  const detailRes = (await hub.callTool('aap_trace', {
    domain: 'all',
    mode: 'detail',
    traceId: task1.structuredContent.hubTraceId,
  })).structuredContent;
  assert.equal(detailRes.domain, 'hub');
  assert.equal(detailRes.children?.length, 1);
  assert.equal(detailRes.children[0].traceId, task1.structuredContent.traceId);
  assert.ok(detailRes.children[0].summary.anomalyTags.includes('HIGH_RAW_COORD_RATIO'));
  assert.ok(detailRes.children[0].summary.screenshots.includes('/tmp/wechat-0.jpg'));

  // 5. aap_trace(mode='optimize') 输出定位健康度与 Recipe 沉淀候选
  const optRes = (await hub.callTool('aap_trace', { domain: 'desktop', mode: 'optimize' })).structuredContent;
  assert.equal(optRes.totalTraces, 2);
  assert.ok(optRes.targetingHealth.some(h => h.target === 'WeChat' && h.rawCoordPct === 100));
  assert.ok(optRes.recipeCandidates.some(c => c.target === 'WeChat' && c.okRuns === 2));

  // 6. Runtime 事件读写
  await appendRuntimeEvent({ component: 'supervisor:aap', kind: 'worker_reloaded', reason: 'generation_changed' }, { env });
  const rtRes = (await hub.callTool('aap_trace', { mode: 'runtime', limit: 10 })).structuredContent;
  assert.equal(rtRes.events.length, 1);
  assert.equal(rtRes.events[0].kind, 'worker_reloaded');
  assert.ok(task2.structuredContent.hubTraceId);
});

test('analyzeUnifiedTraces 支持版本回归对比（compareFrom..compareTo）', async t => {
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aap-trace-cmp-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: dataDir };
  const desktopDir = path.join(dataDir, 'mcp', 'computer_use', 'traces');
  await mkdir(desktopDir, { recursive: true });
  await writeFile(path.join(desktopDir, 'index.jsonl'), [
    JSON.stringify({ traceId: 'cu_old_0001', tool: 'desktop_task', ok: true, elapsedMs: 6000, aapVersion: 'v0.1.92', tokens: { inputTokens: 2000, outputTokens: 200 }, ts: '2026-12-04T01:00:00.000Z' }),
    JSON.stringify({ traceId: 'cu_old_0002', tool: 'desktop_task', ok: false, errorCode: 'TIMEOUT', elapsedMs: 12000, aapVersion: 'v0.1.92', tokens: { inputTokens: 3000, outputTokens: 100 }, ts: '2026-12-04T01:01:00.000Z' }),
    JSON.stringify({ traceId: 'cu_new_0001', tool: 'desktop_task', ok: true, elapsedMs: 3000, aapVersion: 'v0.1.93', tokens: { inputTokens: 1000, outputTokens: 150 }, ts: '2026-12-05T01:00:00.000Z' }),
    JSON.stringify({ traceId: 'cu_new_0002', tool: 'desktop_task', ok: true, elapsedMs: 3200, aapVersion: 'v0.1.93', tokens: { inputTokens: 1100, outputTokens: 150 }, ts: '2026-12-05T01:01:00.000Z' }),
  ].join('\n') + '\n', 'utf8');

  const records = await listUnifiedTraces(env, { source: 'desktop' });
  const report = analyzeUnifiedTraces(records, { source: 'desktop', compareFrom: 'v0.1.92', compareTo: 'v0.1.93' });
  assert.equal(report.versionComparison?.delta?.successRateDeltaPct, 50);
  assert.ok(report.versionComparison.delta.p95DurationDeltaMs < 0);
  assert.ok(report.versionComparison.delta.avgTokensDelta < 0);

  // 直接验证 executeHubTraceQuery 传 compareFrom/compareTo
  const q = await executeHubTraceQuery(env, { domain: 'desktop', mode: 'optimize', compareFrom: '0.1.92', compareTo: '0.1.93' });
  assert.equal(q.versionComparison.from, 'v0.1.92');
  assert.equal(q.versionComparison.to, 'v0.1.93');

  // readRuntimeEvents 空目录容错
  const rt = await readRuntimeEvents(env);
  assert.equal(rt.events.length, 0);

  // readTraceDetail 找不到时抛出 TRACE_NOT_FOUND
  await assert.rejects(
    () => readTraceDetail(env, { domain: 'all', traceId: 'cu_missing_0001' }),
    err => err?.code === 'TRACE_NOT_FOUND',
  );
});

test('summarizeTraceEvents attributes browser observation tools to observeMs/captureMs and analyzeUnifiedTraces filters ephemeral loopback recipe candidates', () => {
  const summary = summarizeTraceEvents([
    { ts: '2026-12-06T00:00:00.000Z', event: 'trace_started', domain: 'browser', tool: 'browser_task' },
    { ts: '2026-12-06T00:00:01.000Z', event: 'tool_result', tool: 'snapshot', durationMs: 600, ok: true },
    { ts: '2026-12-06T00:00:02.000Z', event: 'tool_result', tool: 'screenshot', durationMs: 900, ok: true },
    { ts: '2026-12-06T00:00:03.000Z', event: 'tool_result', tool: 'query', durationMs: 250, ok: true },
    { ts: '2026-12-06T00:00:04.000Z', event: 'tool_result', tool: 'run', durationMs: 1200, ok: true },
  ], { domain: 'browser' });
  assert.equal(summary.breakdownMs.observeMs, 1750);
  assert.equal(summary.breakdownMs.captureMs, 900);
  assert.equal(summary.breakdownMs.actionMs, 1200);
  assert.equal(summary.counts.observeCount, 3);
  assert.equal(summary.counts.actionCount, 1);

  const report = analyzeUnifiedTraces([
    { traceId: 'b1', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'http://127.0.0.1:5352', durationMs: 4000, recordedAt: '2026-12-06T00:00:00.000Z' },
    { traceId: 'b2', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'http://127.0.0.1:5352', durationMs: 4100, recordedAt: '2026-12-06T00:01:00.000Z' },
    { traceId: 'b3', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'http://127.0.0.1:5352', durationMs: 4200, recordedAt: '2026-12-06T00:02:00.000Z' },
    { traceId: 'r1', workflowHash: 'a'.repeat(64), domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://ops.example.com', durationMs: 8000, recordedAt: '2026-12-06T00:03:00.000Z' },
    { traceId: 'r2', workflowHash: 'a'.repeat(64), domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://ops.example.com', durationMs: 8500, recordedAt: '2026-12-06T00:04:00.000Z' },
    { traceId: 'r3', workflowHash: 'a'.repeat(64), domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://ops.example.com', durationMs: 8200, recordedAt: '2026-12-06T00:05:00.000Z' },
  ]);
  assert.equal(report.recipeCandidates.some(c => c.target.includes('127.0.0.1')), false);
  assert.equal(report.recipeCandidates.some(c => c.target === 'https://ops.example.com' && c.readyForPromotion), true);
});

test('trace-engine P1 fixes: full redaction, focusedApp target fallback, includeLocalhost, bounded index scan, updated wording', async t => {
  // 1. Redaction: recipeParams -> recipeParamKeys, card/pin (without redacting ping), JWT, AWS AKIA, Basic auth
  const safe = sanitizeTraceArgs({
    recipeParams: { account: 'alice', secretVal: '123' },
    cardNumber: '4111-1111',
    userPin: '9988',
    pin: '1234',
    ping: 'pong',
    note: 'Basic dXNlcjpwYXNz eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh12345678 AKIAIOSFODNN7EXAMPLE',
  });
  assert.deepEqual(safe.recipeParamKeys, ['account', 'secretVal']);
  assert.equal(safe.recipeParams, undefined);
  assert.equal(safe.cardNumber, '[REDACTED]');
  assert.equal(safe.userPin, '[REDACTED]');
  assert.equal(safe.pin, '[REDACTED]');
  assert.equal(safe.ping, 'pong');
  assert.doesNotMatch(safe.note, /dXNlcjpwYXNz|eyJhbGci|AKIAIOSFODNN7EXAMPLE/);
  assert.match(safe.note, /Basic \[REDACTED\]/);
  assert.match(safe.note, /\[REDACTED_JWT\]/);
  assert.match(safe.note, /\[REDACTED\]/);

  // 2. diagnoseSingleTrace uses desktop_batch instead of outdated act_batch
  const obsDiag = diagnoseSingleTrace([
    { ts: '2026-12-06T00:00:00.000Z', event: 'observe', durationMs: 3500, a11yMs: 1000, captureMs: 2500 },
  ]);
  const obsFinding = obsDiag.findings.find(f => f.code === 'OBSERVE_LATENCY_HIGH');
  assert.ok(obsFinding);
  assert.match(obsFinding.suggestion, /desktop_batch/);
  assert.doesNotMatch(obsFinding.suggestion, /act_batch/);

  // 3. focusedApp fallback + includeLocalhost in executeHubTraceQuery + non-L2 batch recommendation wording + bounded index scan
  const dataDir = await mkdtemp(path.join(tmpdir(), 'aap-trace-p1-'));
  t.after(() => rm(dataDir, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: dataDir };
  const browserDir = path.join(dataDir, 'mcp', 'browser_task', 'browser-recovery', 'traces');
  const desktopDir = path.join(dataDir, 'mcp', 'computer_use', 'traces');
  await mkdir(browserDir, { recursive: true });
  await mkdir(desktopDir, { recursive: true });

  await writeFile(path.join(desktopDir, 'index.jsonl'), [
    JSON.stringify({ traceId: 'cu_focus_1', tool: 'desktop_batch', ok: true, elapsedMs: 2500, steps: 4, focusedApp: 'Excel', workflowHash: 'b'.repeat(64), ts: '2026-12-06T01:00:00.000Z' }),
    JSON.stringify({ traceId: 'cu_focus_2', tool: 'desktop_batch', ok: true, elapsedMs: 2600, steps: 4, focusedApp: 'Excel', workflowHash: 'b'.repeat(64), ts: '2026-12-06T01:01:00.000Z' }),
    JSON.stringify({ traceId: 'cu_focus_3', tool: 'desktop_batch', ok: true, elapsedMs: 2400, steps: 4, focusedApp: 'Excel', workflowHash: 'b'.repeat(64), ts: '2026-12-06T01:02:00.000Z' }),
  ].join('\n') + '\n', 'utf8');

  const optimize = () => executeHubTraceQuery(env, { domain: 'desktop', mode: 'optimize' });
  assert.equal((await optimize()).recipeCandidates[0].readyForPromotion, false);
  const detail = JSON.stringify({ event: 'action', action: 'hotkey', keys: ['ctrl', 'f'], ok: true });
  await writeFile(path.join(desktopDir, 'cu_focus_3.jsonl'), detail);
  const deskOpt = await optimize();
  assert.equal(deskOpt.recipeCandidates[0]?.target, 'Excel');
  assert.equal(deskOpt.recipeCandidates[0]?.suggestedCommand, 'aap recipe compile-from-trace cu_focus_3 --domain desktop --dry-run --json');
  assert.ok(deskOpt.recommendations.some(r => r.includes('desktop_batch') && !r.includes('L2 任务')));

  await writeFile(path.join(desktopDir, 'cu_focus_3.jsonl'), detail + '\n{broken');
  await writeFile(path.join(desktopDir, 'cu_focus_2.jsonl'), detail);
  assert.equal((await optimize()).recipeCandidates[0].sampleTraceId, 'cu_focus_2');
  await writeFile(path.join(desktopDir, 'cu_focus_2.jsonl'), JSON.stringify({ event: 'trace_finished' }));
  assert.equal((await optimize()).suggestedCommands.length, 0);

  // Localhost candidates excluded by default, included when includeLocalhost=true
  await writeFile(path.join(browserDir, 'index.jsonl'), Array.from({ length: 12 }, (_, i) => JSON.stringify({
    traceId: `bu_local_${String(i).padStart(2, '0')}`,
    tool: 'browser_task',
    ok: true,
    elapsedMs: 3000,
    origin: 'http://127.0.0.1:4173',
    ts: `2026-12-06T02:${String(i).padStart(2, '0')}:00.000Z`,
    pad: 'z'.repeat(200),
  })).join('\n') + '\n', 'utf8');

  const optDefault = await executeHubTraceQuery(env, { domain: 'browser', mode: 'optimize' });
  assert.equal(optDefault.recipeCandidates.length, 0);
  const optWithLocal = await executeHubTraceQuery(env, { domain: 'browser', mode: 'optimize', includeLocalhost: true });
  assert.equal(optWithLocal.recipeCandidates.length, 1);
  assert.equal(optWithLocal.recipeCandidates[0].target, 'http://127.0.0.1:4173');

  // Bounded filtered index scan respects maxEntries cap
  const coverage = [];
  const capped = await listUnifiedTraces(env, { coverage, source: 'browser', tool: 'browser_task', maxEntries: 3 });
  assert.equal(capped.length, 3);
  assert.equal(coverage[0].truncated, true);
  assert.equal(capped[0].traceId, 'bu_local_11');
});

test('trace suggestions preserve known failures and never forward trace data', async () => {
  const { diagnoseFailure } = await import('./trace-suggestion.mjs');
  let calls = 0;
  const host = { approved: true, chooseOne: async () => { calls++; } };
  const sample = { status: 'failed', observation: 'Nothing moved.' };
  for (const [patch, category] of [
    [{ status: 'ok' }, null], [{ status: 'blocked' }, null],
    [{ errorCode: 'APPROVAL_REQUIRED' }, 'safety_guard_blocked'],
    [{ errorCode: 'CUSTOM_CODE' }, 'execution_error'],
    [{ observation: 'Timed out.' }, 'timeout'],
  ]) {
    const result = await diagnoseFailure({ ...sample, ...patch }, host);
    assert.deepEqual(result, { category, outcome: 'skip' });
  }
  for (const patch of [
    { url: 'private' }, { error: 'private' }, { observation: 'Visit https://example.invalid' },
    { observation: 'TOKEN_SECRET' }, { observation: 'a'.repeat(161) }, { observation: 'a\nb' },
  ]) {
    await assert.rejects(diagnoseFailure({ ...sample, ...patch }, host), /sample/);
  }
  assert.equal((await diagnoseFailure(sample, { chooseOne: host.chooseOne })).outcome, 'review');
  assert.equal(calls, 0);
});

test('trace suggestions require affirmative, consistent MCP evidence and a single approved call', async () => {
  const { diagnoseFailure } = await import('./trace-suggestion.mjs');
  const observation = 'A notification takes the tap meant for the row.';
  const sample = { status: 'failed', observation };
  const invoke = async patch => {
    let calls = 0;
    const result = await diagnoseFailure(sample, { approved: true, chooseOne: async (args, signal) => {
      calls++;
      assert.deepEqual(Object.keys(args).sort(), ['options', 'question', 'state']);
      assert.equal(args.state, observation);
      assert.equal(signal.aborted, false);
      return { structuredContent: { choice: args.options[0], needs_review: false, confidence: 0.92,
        ...patch(args.options) } };
    } });
    assert.equal(calls, 1);
    assert.equal(result.category, 'execution_error');
    return result;
  };
  assert.equal((await invoke(() => ({}))).outcome, 'occlusion');
  for (const patch of [
    () => ({ confidence: undefined }), () => ({ confidence: 0.79 }), () => ({ needs_review: true }),
    () => ({ choice: 'unrecognized' }), options => ({ choice: options[2] }),
    options => ({ probabilities: { [options[0]]: 0.05, [options[1]]: 0.95 } }),
  ]) assert.equal((await invoke(patch)).outcome, 'review');

  for (const chooseOne of [undefined, () => { throw Error('private'); }, () => ({ isError: true })]) {
    const result = await diagnoseFailure(sample, { approved: true, chooseOne });
    assert.deepEqual(result, { category: 'execution_error', outcome: 'review', reason: 'unavailable' });
  }
  let calls = 0;
  for (const [text, outcome] of [
    ['The dialog blocks the button.', 'occlusion'], ['回读的字段值与预期不符。', 'mismatch'],
    ['遮罩挡住按钮，字段值也不一致。', 'review'], ['可能有弹层。', 'review'],
    ['No layer blocked the click.', 'review'],
  ]) {
    const result = await diagnoseFailure({ ...sample, observation: text }, {
      approved: !text.startsWith('No'), chooseOne: () => { calls++; },
    });
    assert.equal(result.outcome, outcome);
  }
  assert.equal(calls, 0);
});

test('trace suggestion deadline aborts the one outstanding call without retry', async t => {
  const { diagnoseFailure } = await import('./trace-suggestion.mjs');
  t.mock.timers.enable({ apis: ['setTimeout'] });
  let calls = 0;
  let signal;
  const result = diagnoseFailure({ status: 'failed', observation: 'Nothing moved.' }, {
    approved: true, chooseOne: (_, received) => {
      signal = received;
      calls++;
      return new Promise(() => {});
    },
  });
  t.mock.timers.tick(15_000);
  assert.equal((await result).reason, 'timeout');
  assert.equal(signal.aborted, true);
  assert.equal(calls, 1);
});

test('trace suggestions with competing event and count evidence stay local', async () => {
  const { prepareFailure, diagnoseFailure } = await import('./trace-suggestion.mjs');
  const event = '本次点击由悬浮工具条收到，目标卡片没有收到。';
  const count = '同期完整卡片列表应有十二张，实际只有十张。';
  let calls = 0;
  for (const observation of [
    event + count,
    '预期五条，实有三条。侧栏接收了点击，按钮未收到事件。',
    event + '实际数量与预期不符。',
    '浮层挡住目标。' + count,
  ]) {
    const sample = { status: 'failed', observation };
    const expected = { category: 'execution_error', outcome: 'review', reason: 'conflict' };
    assert.deepEqual(prepareFailure(sample), expected, observation);
    assert.deepEqual(await diagnoseFailure(sample, { approved: true, chooseOne: () => { calls++; } }), expected);
  }
  assert.equal(calls, 0);
  for (const observation of [event, count, event + '应有十二张，实际有十二张。', event + '应有两行，实际为二行。']) {
    assert.ok(prepareFailure({ status: 'failed', observation }).request, observation);
  }
  assert.equal(prepareFailure({ status: 'failed', observation: '目标收到点击。数据不同。' }).outcome, 'mismatch');
});

test('trace suggestions keep negation, uncertainty and explicit missing evidence local', async () => {
  const { diagnoseFailure } = await import('./trace-suggestion.mjs');
  let calls = 0;
  const host = { approved: true, chooseOne: ({ options }) => {
    calls++;
    return { structuredContent: { choice: options[0], needs_review: false, confidence: 0.95 } };
  } };
  for (const observation of [
    '弹窗不遮挡目标。', '弹窗或许遮住了按钮。', '遮罩没挡住按钮。', '没有证据。', '无法判断原因。', '缺证。', '信息不够。', 'Missing evidence.',
    'The overlay didn’t block the button.', "The dialog didn't cover the target.",
    'The modal may block the button.', 'No layer blocked the click.', 'Not enough evidence.',
    'The dialog cannot block the button.', 'The banner can’t cover the button.', 'A modal can not intercept a click.',
    'The actual value does not differ from the expected value.', '未发现实际值与预期不符。',
    '浮层挡住按钮，但两份记录互相矛盾。', '实际值不同，缺少独立期望基准。', '多个原因同时存在。',
    'The observations conflict but a modal covers the target.', 'The count differs from yesterday without a baseline.',
    'The overlay blocked the button. Another report says the overlay did not block the button.',
  ]) {
    const result = await diagnoseFailure({ status: 'failed', observation }, host);
    assert.equal(result.outcome, 'review', observation);
  }
  for (const observation of ['无匹配数据，实际数量与预期不符。', 'The value doesn’t match the expected total.']) {
    assert.equal((await diagnoseFailure({ status: 'failed', observation }, host)).outcome, 'mismatch');
  }
  assert.equal(calls, 0);
});

test('trace suggestions validate the full distribution and read input fields once', async () => {
  const { diagnoseFailure } = await import('./trace-suggestion.mjs');
  const observation = 'The help card received the tap meant for the link.';
  for (const [scores, outcome] of [
    [[0.95, 0.94, 0.93], 'review'], [[0.95], 'review'], [[0.95, 0.05], 'review'],
    [[0.95, 0.04, 0.01], 'occlusion'],
  ]) {
    let reads = 0;
    const sample = { status: 'failed', get observation() { return ++reads === 1 ? observation : 'private'; } };
    const result = await diagnoseFailure(sample, { approved: true, chooseOne: ({ state, options }) => {
      assert.equal(state, observation);
      return { structuredContent: { choice: options[0], needs_review: false, confidence: 0.95,
        probabilities: Object.fromEntries(scores.map((v, i) => [options[i], v])) } };
    } });
    assert.equal(reads, 1);
    assert.equal(result.outcome, outcome);
  }
});

test('trace suggestion evaluation stops before recording malformed receipts', async () => {
  const { evaluate } = await import('../../scripts/trace-diagnosis.mjs');
  for (const patch of [
    { confidence: 'private' }, { needs_review: 'false' }, { confidence: 1.1 }, { choice: 'other' },
    { elapsed_ms: undefined }, { elapsed_ms: -1 }, { cost_usd: undefined }, { cost_usd: -1 },
    { probabilities: {} },
  ]) {
    let calls = 0;
    const recorded = [];
    await assert.rejects(evaluate('dev', {
      chooseOne: ({ options }) => {
        calls++;
        return { structuredContent: { choice: options[0], confidence: 0.9, needs_review: false,
          cost_usd: 0, elapsed_ms: 1, ...patch } };
      },
      record: row => recorded.push(row),
    }), /usage/);
    assert.equal(calls, 1);
    assert.ok(recorded.every(row => !row.call));
  }
});

test('trace suggestion evaluation snapshots callback fields and isolates recorded rows', async () => {
  const { evaluate } = await import('../../scripts/trace-diagnosis.mjs');
  let calls = 0;
  const summary = await evaluate('dev', {
    chooseOne: ({ options }) => {
      calls++;
      let reads = 0;
      return { structuredContent: { choice: options[0], needs_review: false, elapsed_ms: 1, cost_usd: 0,
        get confidence() { return ++reads === 1 ? 0.95 : 'private'; },
        get model() { throw Error('not needed'); } } };
    },
    record: row => {
      if (row.call) {
        assert.equal(row.call.confidence, 0.95);
        assert.equal(row.assisted, 'occlusion');
        row.call.cost_usd = 99;
      }
    },
  });
  assert.ok(calls > 0);
  assert.equal(summary.usd, 0);
});

test('trace suggestion replay rejects duplicate, orphan, missing or malformed evidence', async () => {
  const { replay } = await import('../../scripts/trace-diagnosis.mjs');
  const fixture = async name => JSON.parse(await readFile(
    new URL('../../tests/fixtures/' + name + '.json', import.meta.url), 'utf8')).dev;
  const samples = await fixture('trace-diagnosis');
  const receipts = await fixture('trace-decisions');
  assert.equal((await replay(samples, receipts, replayDigest(samples, receipts))).baseline.eligible, 10);
  for (const mutate of [
    (s, r) => s.push(s[0]), (s, r) => r.push(r[0]), (s, r) => r.pop(),
    (s, r) => { r[0].id = 'unknown'; }, (s, r) => { r[0].ms.rules = 'invalid'; }, (s, r) => { r[2].ms.assisted = -10; },
    (s, r) => { delete r[2].call.elapsed_ms; }, (s, r) => { delete r[2].call.cost_usd; },
    (s, r) => { r[2].call.probabilities = [0.95, 0.94, 0.93]; },
    (s, r) => { r[2].call.hash = r[3].call.hash; },
  ]) {
    const copy = structuredClone([samples, receipts]);
    mutate(...copy);
    await assert.rejects(replay(...copy, replayDigest(...copy)));
  }
});

function replayDigest(cases, rows) {
  return createHash('sha256').update(JSON.stringify([cases, rows])).digest('hex');
}

test('trace suggestion replay detects removal or relabeling even for retired calls', async () => {
  const { replay } = await import('../../scripts/trace-diagnosis.mjs');
  const load = async name => JSON.parse(await readFile(
    new URL('../../tests/fixtures/' + name + '.json', import.meta.url), 'utf8')).dev;
  const cases = await load('trace-diagnosis');
  const rows = await load('trace-decisions');
  const seal = replayDigest(cases, rows);
  const index = cases.findIndex(({ id }) => id === 'dev-7');
  assert.ok(rows[index].call);
  for (const mutate of [
    row => { delete row.call; },
    row => { row.assisted = 'occlusion'; },
    row => { row.call.cost_usd = 0; },
  ]) {
    const changed = structuredClone(rows);
    mutate(changed[index]);
    await assert.rejects(replay(cases, changed, seal));
  }
});

test('trace suggestion evaluation without probabilities survives JSON round trip', async () => {
  const { evaluate, replay } = await import('../../scripts/trace-diagnosis.mjs');
  const cases = JSON.parse(await readFile(
    new URL('../../tests/fixtures/trace-diagnosis.json', import.meta.url), 'utf8')).dev;
  const rows = [];
  await evaluate('dev', {
    chooseOne: ({ options }) => ({ structuredContent: {
      choice: options[1], confidence: 0.9, needs_review: false, elapsed_ms: 1, cost_usd: 0,
    } }),
    record: row => rows.push(row),
  });
  const seal = replayDigest(cases, rows);
  const stored = JSON.parse(JSON.stringify(rows));
  assert.deepEqual(rows, stored);
  assert.deepEqual(await replay(cases, rows, seal), await replay(cases, stored, seal));
});

test('summarizeTraceEvents aggregates pulseSummary and overlapMs without mutating non-pulse trace shape', () => {
  const legacy = summarizeTraceEvents([
    { event: 'model_request', durationMs: 100 },
    { event: 'observe', durationMs: 50, a11yMs: 20, captureMs: 30 },
  ]);
  assert.equal(legacy.pulseSummary, undefined);
  assert.equal(legacy.overlapMs, undefined);

  const pulsed = summarizeTraceEvents([
    { event: 'model_request', durationMs: 100 },
    {
      type: 'pulse.step',
      pulse: {
        stepIndex: 1,
        overlapMs: 75,
        latencyMs: 35,
        speculative: 'hit',
        dispatchState: 'dispatched',
      },
    },
  ]);
  assert.equal(pulsed.overlapMs, 75);
  assert.equal(pulsed.pulseSummary.totalPulseEvents, 1);
  assert.equal(pulsed.pulseSummary.speculativeHitCount, 1);
});

test('trace evidence gaps never count as healthy execution', () => {
  assert.equal(analyzeUnifiedTraces([]).successRate, null);
  const report = analyzeUnifiedTraces([{ tool: 'desktop_task', status: 'failed', traceId: 'missing1' }]);
  assert.equal(report.failureClusters[0].category, 'missing_error_detail');
  assert.doesNotMatch(report.recommendations.join(), /运行健康/);
  assert.equal(diagnoseSingleTrace([{ event: 'tool_interrupted' }]).severity, 'error');
  assert.equal(diagnoseSingleTrace([{ event: 'trace_finished', effect: 'UNKNOWN' }]).severity, 'warning');
  assert.equal(extractHubToolOutcome({}, { operation: { operationId: 'op2' } }).operationId, 'op2');
  assert.equal(extractHubToolOutcome({}, { ok: false, error: { operationId: 'op1' } }).operationId, 'op1');
});

test('trace evidence separates workflows and measures calls per successful operation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-evidence-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const env = { AAP_DATA_DIR: dir };
  for (const [idx, selector] of ['#a', '#b', '#a', '#a', '#a'].entries()) {
    const trace = await createUnifiedTrace({ domain: 'browser', tool: 'browser_task', env });
    await trace.record('batch_step', { ok: true, stepSpec: { op: 'read', selector } });
    await trace.record('model_turn', { inputTokens: 3, outputTokens: 2 });
    await trace.finish({ ok: true, extraIndex: { origin: 'https://a.test', workflowGoal: idx === 2 ? 'private-goal' : 'normal-goal', operationId: 'op' + idx } });
    const result = await executeHubTraceQuery(env, { mode: 'optimize', domain: 'browser' });
    assert.equal(result.suggestedCommands.length, idx === 4 ? 1 : 0);
  }
  const rows = await listUnifiedTraces(env, { source: 'browser' });
  assert.doesNotMatch(await readFile(rows[0].file, 'utf8'), /private-goal|normal-goal|#a/);
  assert.equal(new Set(rows.map(row => row.workflowHash)).size, 3);
  assert.equal(analyzeUnifiedTraces(rows.map(row => ({ ...row, workflowHash: undefined }))).suggestedCommands.length, 0);
  const report = analyzeUnifiedTraces([rows[0], { ...rows[0], traceId: 'retry001', status: 'failed' }]);
  assert.equal(report.taskMetrics.callsPerSuccess, 2);
  assert.equal(report.taskMetrics.tokensPerSuccess, 10);
  assert.equal(report.taskMetrics.p95Calls, 2);
});

test('taskMetrics deduplicates forwarded traces and marks incomplete version evidence', () => {
  const opts = { compareFrom: 'v1', compareTo: 'v2' };
  const row = { tool: 'desktop_task', domain: 'desktop', platform: 'win32', status: 'ok',
    target: 'Demo', durationMs: 100, workflowHash: 'a'.repeat(64), tokens: { inputTokens: 2, outputTokens: 1 } };
  const rows = ['v1', 'v2'].flatMap(aapVersion => Array.from({ length: 20 }, (_, idx) => ({
    ...row, traceId: aapVersion + '_trace_' + idx, operationId: 'op' + idx, aapVersion,
  })));
  const withHub = analyzeUnifiedTraces([
    { ...row, traceId: 'hub_root', domain: 'hub', childTraceIds: [rows[0].traceId] }, rows[0],
  ]);
  assert.equal(withHub.taskMetrics.tasks, 1);
  assert.equal(withHub.taskMetrics.tokensPerSuccess, 3);
  assert.equal(analyzeUnifiedTraces(rows, opts).versionComparison.comparable, true);
  const mixed = rows.map((r, i) => ({ ...r, gitSha: i === 0 ? 'aaaaaaab' : 'bbbbbbba' }));
  assert.ok(analyzeUnifiedTraces(mixed, opts).versionComparison.reasons.includes('mixed_build'));
  const changedModel = rows.map(r => ({ ...r, model: r.aapVersion === 'v1' ? 'one' : 'two' }));
  assert.equal(analyzeUnifiedTraces(changedModel, opts).versionComparison.comparable, false);
  assert.equal(extractHubToolOutcome({ isError: true }, { code: 'BATCH_TARGET_MISSING' }).errorCode, 'BATCH_TARGET_MISSING');
  assert.equal(analyzeUnifiedTraces(rows, { ...opts, coverage: [{ truncated: true }] }).versionComparison.comparable, false);
  rows[0].workflowHash = undefined;
  assert.equal(analyzeUnifiedTraces(rows, opts).versionComparison.comparable, false);
  rows[0].effect = 'unknown';
  assert.equal(analyzeUnifiedTraces([rows[0]]).taskMetrics.successes, 0);
});

test('separate repeated implicit runs, count model requests, and do not promote retries across versions', () => {
  const row = { domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://workflow.test',
    durationMs: 2000, workflowHash: 'b'.repeat(64), modelRequests: 2, operationId: 'browser_implicit:' + '1'.repeat(24) };
  const records = [1, 2, 3].map(i => ({ ...row, traceId: 'browser_' + i }));
  const report = analyzeUnifiedTraces(records);
  assert.equal(report.taskMetrics.tasks, 3);
  assert.equal(report.taskMetrics.modelRequestsPerSuccess, 2);
  assert.equal(report.recipeCandidates[0]?.readyForPromotion, true);
  const retried = records.map((r, i) => ({ ...r, operationId: 'explicit', aapVersion: i === 2 ? 'v2' : 'v1' }));
  const totals = analyzeUnifiedTraces(retried);
  assert.equal(totals.taskMetrics.tasks, 2);
  assert.equal(totals.taskMetrics.p95ModelRequests, 4);
  assert.equal(totals.suggestedCommands.length, 0);
  assert.equal(analyzeUnifiedTraces([{ ...row, modelRequests: undefined }]).taskMetrics.modelRequestsPerSuccess, null);
});

test('Top-10 #3/#8/#10: USER_ACCESS_REQUIRED maps to blocked, recipeName propagates in meta, and trace summary preserves stepSpec.op/cacheRead/timings', async t => {
  // #3 USER_ACCESS_REQUIRED & POINT_APPROVAL_REQUIRED align as status='blocked' in both browser index and Hub outcome
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-top10-trace-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const traceDir = path.join(dir, 'mcp', 'browser_task', 'browser-recovery', 'traces');
  await mkdir(traceDir, { recursive: true });
  await writeFile(path.join(traceDir, 'index.jsonl'), [
    JSON.stringify({ ts: new Date().toISOString(), domain: 'browser', tool: 'browser_task', ok: false, errorCode: 'USER_ACCESS_REQUIRED', traceId: 'b1', elapsedMs: 4000 }),
    JSON.stringify({ ts: new Date().toISOString(), domain: 'browser', tool: 'browser_task', ok: false, errorCode: 'POINT_APPROVAL_REQUIRED', traceId: 'b2', elapsedMs: 3000 }),
  ].join('\n') + '\n', 'utf8');
  const listed = await listUnifiedTraces({ AAP_DATA_DIR: dir }, { source: 'browser' });
  const blockedAnalysis = analyzeUnifiedTraces(listed);
  assert.equal(blockedAnalysis.blocked, 2);
  assert.equal(blockedAnalysis.failed, 0);
  assert.equal(extractHubToolOutcome({ isError: true }, { error: { code: 'USER_ACCESS_REQUIRED', message: 'Login needed' } }).status, 'blocked');

  // #8 recipeName round-trips through buildDownstreamTraceMeta / extractTraceContextFromMeta
  const meta = buildDownstreamTraceMeta('hub_00000001', { sessionId: 'sess-1', recipeName: 'order-export' });
  const extracted = extractTraceContextFromMeta(meta);
  assert.equal(extracted.recipeName, 'order-export');

  // #10 stepSpec.op fallback, cacheReadInputTokens, and direct tool task_completed.timings
  const summary = summarizeTraceEvents([
    { event: 'batch_step', stepIndex: 1, ok: true, durationMs: 120, stepSpec: { op: 'extract', selector: '.row' } },
    { event: 'model_turn', durationMs: 1500, inputTokens: 1000, outputTokens: 80, cacheReadInputTokens: 700, cacheCreationInputTokens: 100 },
    { event: 'task_completed', timings: { nativeConnectMs: 450, gotoMs: 600, extractMs: 90, tabCleanupMs: 30 } },
  ], { domain: 'browser' });
  assert.equal(summary.counts.actionsByType.extract, 1);
  assert.equal(summary.usage.cacheReadInputTokens, 700);
  assert.equal(summary.usage.cacheCreationInputTokens, 100);
  assert.equal(summary.breakdownMs.observeMs, 90);
  assert.equal(summary.breakdownMs.ipcMs, 480);
  assert.equal(summary.breakdownMs.actionMs, 120);
});
