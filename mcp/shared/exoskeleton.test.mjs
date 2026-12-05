import assert from 'node:assert/strict';
import { spawn } from 'node:child_process';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdir, mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { createInterface } from 'node:readline';
import { test } from 'node:test';
import { fileURLToPath } from 'node:url';
import { acquireCrossProcessLease, sweepStaleLeases } from './cross-process-lease.mjs';
import { atomicWriteJson, mergePreservingEnvelope, readJsonlTolerant, readVersionedJson } from './atomic-fs.mjs';
import { pruneExpiredArtifacts, rotateJsonlIfOversized } from './artifact-gc.mjs';
import { isGatewayUnavailableError, probeL2Gateway } from './gateway-auth.mjs';
import { callAnthropicMessages, destroySharedMessageAgents } from './messages-client.mjs';
import {
  compileRecipeArtifactFromTraceEvents,
  compileRecipeFromTraceEvents,
  evaluatePolicyGate,
  evaluateRecipeAssertions,
  extractRecipePlaceholders,
  openStateKernel,
  renderRecipeSteps,
} from './state-kernel.mjs';
import { createAapHub } from '../hub.mjs';
import {
  buildDryRunMockRoutes,
  buildReadOnlyNetworkShieldRoutes,
  classifyNetworkSideEffect,
  computeSideEffectFingerprint,
  extractDryRunIntercepts,
  extractReadOnlyBlockedWrites,
  extractSideEffectSummary,
  redactDryRunBody,
} from '../browser_task/web-dry-run.mjs';
import { createMockRouteEvaluator } from '../browser_task/mock-routes.mjs';
import { sanitizeProbeOutput, validateReadOnlyProbeCode } from '../browser_task/browser-readonly-probe.mjs';
import { analyzeUnifiedTraces } from './trace-engine.mjs';
import { assessRecipeQuality, computeRecipeSkeleton, normalizeRouteTemplate } from './recipe-compiler.mjs';
import { HelperClient } from '../computer_use/helper-client.mjs';

test('cross-process lease enforces exclusion and auto-reclaims dead PID locks', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-lease-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  const first = await acquireCrossProcessLease({ dir, scope: 'desktop', key: 'physical', purpose: 'task-A', waitTimeoutMs: 500 });
  await assert.rejects(
    () => acquireCrossProcessLease({ dir, scope: 'desktop', key: 'physical', purpose: 'task-B', waitTimeoutMs: 120 }),
    err => err?.code === 'RESOURCE_LEASE_BUSY',
  );
  await first.release();

  // 写入一个已死亡 PID + 过期的陈旧锁，验证新请求和 sweepStaleLeases 都能自动安全回收
  const staleFile = path.join(dir, 'desktop__physical.lease.json');
  await writeFile(staleFile, JSON.stringify({
    leaseId: 'stale-id',
    pid: 99999999,
    expiresAt: Date.now() - 10_000,
    purpose: 'crashed-proc',
  }), 'utf8');

  const swept = await sweepStaleLeases(dir, { fix: false });
  assert.equal(swept.stale.length, 1);

  const acquired = await acquireCrossProcessLease({ dir, scope: 'desktop', key: 'physical', purpose: 'recovered', waitTimeoutMs: 500 });
  assert.ok(acquired.leaseId);
  await acquired.release();
});

test('atomic-fs supports N-1/N+1 round-trip compatibility, SCHEMA_TOO_NEW guard, and last-good recovery', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-atomic-test-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const file = path.join(dir, 'config.json');

  // v2 写入额外未知字段，minReaderVersion=1 允许回滚到 v1 安全读写
  await atomicWriteJson(file, { schemaVersion: 2, minReaderVersion: 1, name: 'work', futureFlag: { keepMe: true } });
  const readAsV1 = await readVersionedJson(file, { maxSupportedVersion: 1 });
  assert.equal(readAsV1.ok, true);
  assert.equal(readAsV1.forwardCompatMode, true);

  // v1 修改已知字段并写回：不得降级 schemaVersion，也不得抹杀 futureFlag
  const merged = mergePreservingEnvelope(readAsV1.data, { name: 'work-updated' }, { currentSchemaVersion: 1, minReaderVersion: 1 });
  assert.equal(merged.schemaVersion, 2);
  assert.deepEqual(merged.futureFlag, { keepMe: true });
  await atomicWriteJson(file, merged, { backupLastGood: true });

  // 模拟文件断电写坏 → 自动隔离为 .corrupt.* 并回退 .last-good
  await writeFile(file, '{"schemaVersion": 2, broken json', 'utf8');
  const recovered = await readVersionedJson(file, { maxSupportedVersion: 2, quarantineOnCorrupt: true, quarantineLogDir: dir });
  assert.equal(recovered.ok, true);
  assert.equal(recovered.recoveredFromLastGood, true);
  assert.equal(recovered.data.name, 'work');
  const files = await readdir(dir);
  assert.ok(files.some(f => f.includes('.corrupt.')));

  // minReaderVersion=3 超出当前支持版本 v2 → 拒读报错 SCHEMA_TOO_NEW，绝不静默清零
  const futureFile = path.join(dir, 'future.json');
  await writeFile(futureFile, JSON.stringify({ schemaVersion: 3, minReaderVersion: 3, items: [1, 2] }), 'utf8');
  const rejected = await readVersionedJson(futureFile, { maxSupportedVersion: 2 });
  assert.equal(rejected.ok, false);
  assert.equal(rejected.code, 'SCHEMA_TOO_NEW');

  // JSONL 容错读：跳过半写尾行
  const logFile = path.join(dir, 'trace.jsonl');
  await writeFile(logFile, '{"event":"a"}\n{"event":"b"}\n{"event":"trun', 'utf8');
  const jsonl = await readJsonlTolerant(logFile);
  assert.equal(jsonl.entries.length, 2);
  assert.equal(jsonl.corruptLines, 1);
  assert.equal(jsonl.lastLineCorrupt, true);
});

test('artifact-gc enforces byte quotas and rotates oversized JSONL indexes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-gc-quota-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const now = Date.now();
  for (let i = 0; i < 4; i += 1) {
    const f = path.join(dir, `clip-${i}.mp4`);
    await writeFile(f, Buffer.alloc(1024, i));
    const dt = new Date(now - (4 - i) * 1000);
    await utimes(f, dt, dt);
  }
  const gcRes = await pruneExpiredArtifacts({
    targets: [{ dir, extensions: ['.mp4'], maxAgeMs: 24 * 3600 * 1000, maxBytes: 2200 }],
    nowMs: now,
  });
  assert.equal(gcRes.deleted, 2);
  assert.deepEqual((await readdir(dir)).sort(), ['clip-2.mp4', 'clip-3.mp4']);

  const idx = path.join(dir, 'index.jsonl');
  await writeFile(idx, Array.from({ length: 20 }, (_, i) => JSON.stringify({ i, pad: 'x'.repeat(80) })).join('\n') + '\n', 'utf8');
  const rot = await rotateJsonlIfOversized(idx, { maxBytes: 500, keepLines: 5 });
  assert.equal(rot.rotated, true);
  assert.equal(rot.droppedLines, 15);
  const afterLines = (await readFile(idx, 'utf8')).trim().split('\n');
  assert.equal(afterLines.length, 5);
});

test('messages-client rejects truncated tool_use SSE stream and retries cleanly', async t => {
  let attempts = 0;
  const server = createServer(async (req, res) => {
    attempts += 1;
    await new Response(req).text();
    res.writeHead(200, { 'content-type': 'text/event-stream' });
    res.write(`event: message_start\ndata: ${JSON.stringify({ type: 'message_start', message: { model: 'demo', usage: { input_tokens: 100 } } })}\n\n`);
    res.write(`event: content_block_start\ndata: ${JSON.stringify({ type: 'content_block_start', index: 0, content_block: { type: 'tool_use', id: 'tu_1', name: 'click', input: {} } })}\n\n`);
    if (attempts === 1) {
      // 模拟流在 tool_use 参数未写完时被异常截断
      res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":100,"y":' } })}\n\n`);
      res.end();
      return;
    }
    res.write(`event: content_block_delta\ndata: ${JSON.stringify({ type: 'content_block_delta', index: 0, delta: { type: 'input_json_delta', partial_json: '{"x":100,"y":200}' } })}\n\n`);
    res.write(`event: content_block_stop\ndata: ${JSON.stringify({ type: 'content_block_stop', index: 0 })}\n\n`);
    res.write(`event: message_delta\ndata: ${JSON.stringify({ type: 'message_delta', delta: { stop_reason: 'tool_use' }, usage: { output_tokens: 12 } })}\n\n`);
    res.write(`event: message_stop\ndata: ${JSON.stringify({ type: 'message_stop' })}\n\n`);
    res.end();
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  t.after(() => { server.close(); destroySharedMessageAgents(); });

  const { body } = await callAnthropicMessages({
    url: `http://127.0.0.1:${server.address().port}/v1/messages`,
    model: 'demo',
    messages: [{ role: 'user', content: 'click' }],
    signal: AbortSignal.timeout(5_000),
  });
  assert.equal(attempts, 2);
  assert.deepEqual(body.content[0].input, { x: 100, y: 200 });
});

test('state-kernel enforces <=5 tables, side-effect ledger, re-entrant HITL, recipe circuit breaker, and trace compilation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-kernel-test-'));
  const dbPath = path.join(dir, 'aap.db');
  const kernel = openStateKernel({ dbPath });
  t.after(async () => {
    kernel.close();
    await rm(dir, { recursive: true, force: true });
  });

  const health = kernel.inspectHealth();
  assert.equal(health.ok, true);
  assert.equal(health.tableCount, 5);

  // 1. 副作用账本防双写
  const r1 = kernel.reserveOperation({ operationId: 'pay-001', domain: 'browser', target: 'https://pay.test', bindingHash: 'h1' });
  assert.equal(r1.ok, true);
  kernel.transitionOperation('pay-001', { state: 'dispatching', effect: 'unknown', traceId: 't1' });
  const r2 = kernel.reserveOperation({ operationId: 'pay-001', domain: 'browser', target: 'https://pay.test', bindingHash: 'h1' });
  assert.equal(r2.ok, false);
  assert.equal(r2.code, 'RECONCILIATION_REQUIRED');
  kernel.transitionOperation('pay-001', { state: 'applied', effect: 'applied', lateReply: { status: 200 } });
  const r3 = kernel.reserveOperation({ operationId: 'pay-001', domain: 'browser', target: 'https://pay.test', bindingHash: 'h1' });
  assert.equal(r3.code, 'OPERATION_ALREADY_APPLIED');

  // 2. 重入式 HITL 票据：批准 -> 漂移拦截 -> 核销 -> 防重复消费
  const ticket = kernel.issueApproval({ operationId: 'pay-002', actionSummary: '确认支付 ¥199', snapshotHash: 'snap-A' });
  const dec = kernel.decideApproval(ticket.approvalId, 'approve_once');
  assert.equal(dec.ok, true);
  const drifted = kernel.verifyAndConsumeApproval({ operationId: 'pay-002', approvalId: ticket.approvalId, currentSnapshotHash: 'snap-B' });
  assert.equal(drifted.ok, false);
  assert.equal(drifted.code, 'TARGET_SNAPSHOT_DRIFTED');
  const consumed = kernel.verifyAndConsumeApproval({ operationId: 'pay-002', approvalId: ticket.approvalId, currentSnapshotHash: 'snap-A' });
  assert.equal(consumed.ok, true);
  const replay = kernel.verifyAndConsumeApproval({ operationId: 'pay-002', approvalId: ticket.approvalId, currentSnapshotHash: 'snap-A' });
  assert.equal(replay.ok, false);

  // 3. 确定性配方渲染、Trace 编译与 3 次连续失败熔断
  const compiled = compileRecipeFromTraceEvents([
    { event: 'action', action: 'click', x: 100, y: 200 },
    { event: 'action', action: 'type_text', textLength: 5 },
    { event: 'action', action: 'hotkey', keys: ['ctrl', 's'] },
  ], { domain: 'desktop' });
  assert.equal(compiled.length, 3);
  assert.equal(compiled[1].text, '{{text}}');

  kernel.saveRecipe({ name: 'save-doc', domain: 'desktop', steps: compiled });
  const rendered = renderRecipeSteps(kernel.getRecipe('save-doc').steps, { text: 'hello world' });
  assert.equal(rendered[1].text, 'hello world');
  kernel.recordRecipeOutcome('save-doc', false);
  kernel.recordRecipeOutcome('save-doc', false);
  const tripped = kernel.recordRecipeOutcome('save-doc', false);
  assert.equal(tripped.disabled, true);
});

test('aap hub exposes compact <=6KB tool surface, strips goto on browser recipe replay, verifies assertions, and enforces single-gate HITL + elicitation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-test-'));
  const dbPath = path.join(dir, 'state', 'aap.db');
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const kernel = openStateKernel({ dbPath, env });
  const calls = [];
  const emitted = [];
  let hub;
  hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:18082/v1/messages', reason: 'ECONNREFUSED' }),
    sendToClient: msg => {
      emitted.push(msg);
      if (msg.method === 'elicitation/create' && msg.id) {
        // 模拟宿主原生确认弹窗：用户同意放行
        setImmediate(() => {
          void hub.handleJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { confirm: true } } });
        });
      }
    },
    callDownstream: async (kind, toolName, args) => {
      calls.push({ kind, toolName, args });
      // 模拟真实下游统一走 evaluatePolicyGate + operations 账本，验证 Hub 绝不双重拦截或双重记账
      if (toolName === 'browser_task') {
        const gate = evaluatePolicyGate({
          domain: 'browser',
          text: args.goal,
          goal: args.goal,
          target: args.startUrl,
          operationId: args.operation?.id,
          approvalId: args.approvalId,
          kernel,
          env,
        });
        if (!gate.allowed) {
          if (gate.approvalRequired) {
            const payload = { status: 'approval_required', ...gate };
            return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
          }
          const payload = { ok: false, error: { code: gate.code, message: gate.message } };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        }
        if (args.operation?.id) {
          const resv = kernel.reserveOperation({ operationId: args.operation.id, domain: 'browser', target: args.startUrl });
          assert.equal(resv.ok, true, `Expected downstream reserveOperation to succeed without Hub conflict, got ${resv.code}`);
          kernel.transitionOperation(args.operation.id, { state: 'applied', effect: 'applied' });
        }
        return { content: [{ type: 'text', text: JSON.stringify({ ok: true, kind, toolName, args }) }], structuredContent: { ok: true } };
      }
      if (toolName === 'browser_batch' && args.dryRun === true) {
        const ticket = kernel.issueApproval({
          operationId: args.operationId || 'dryrun-op-1',
          kind: 'dry_run_guard',
          actionSummary: 'Web Dry-Run 拦截 POST /api/orders',
          riskLevel: 'high',
          requireHumanChannel: true,
        });
        const payload = {
          status: 'approval_required',
          dryRun: true,
          operationId: args.operationId || 'dryrun-op-1',
          approvalId: ticket.approvalId,
          requiresHumanChannel: true,
          interceptedRequests: [{ method: 'POST', url: 'https://shop.example.com/api/orders', bodyKeys: ['amount'] }],
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      const resPayload = {
        ok: true,
        url: args.startUrl || 'https://erp.example.com/report',
        steps: (args.steps || []).map(s => ({ op: s.op, ...(s.op === 'read' ? { text: 'Exported OK' } : {}) })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(resPayload) }], structuredContent: resPayload };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 验证 initialize + tools/list：11 工具 <= 12，总 Schema < 6KB，且 batch 已声明 operationId/approvalId
  const initReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initReply.result.serverInfo.name, 'aap_exoskeleton');
  const listedReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools = listedReply.result.tools;
  assert.equal(tools.length, 11);
  const schemaBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  assert.ok(schemaBytes < 6_000, `Expected compact Hub schema < 6KB, got ${schemaBytes}B`);
  const browserBatchTool = tools.find(item => item.name === 'browser_batch');
  const desktopBatchTool = tools.find(item => item.name === 'desktop_batch');
  assert.ok(browserBatchTool.inputSchema.properties.operationId && browserBatchTool.inputSchema.properties.approvalId);
  assert.ok(desktopBatchTool.inputSchema.properties.operationId && desktopBatchTool.inputSchema.properties.approvalId);

  // 2. 验证按需披露高级参数文档（含 browser.dry_run）
  const dryRunDoc = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'aap_discover', arguments: { topic: 'browser.dry_run' } } })).result;
  assert.match(dryRunDoc.content[0].text, /dryRun/);

  // 3. 验证纯 MCP aap_recipe save + aap_discover 暴露 paramsSchema + browser_batch 剥离首步 goto + 断言校验
  const savedReply = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'aap_recipe',
      arguments: {
        op: 'save',
        name: 'export-report',
        domain: 'browser',
        description: 'Export weekly report',
        steps: [
          { op: 'goto', url: 'https://erp.example.com/report?week={{week}}' },
          { op: 'click', selector: '#export-btn' },
          { op: 'read', selector: '#status' },
        ],
        assertions: [
          { type: 'url_prefix', value: 'https://erp.example.com/report' },
          { type: 'step_text_includes', stepIndex: 1, value: 'Exported' },
        ],
      },
    },
  })).result;
  assert.equal(savedReply.isError, undefined);

  const discovered = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'aap_discover', arguments: {} } })).result.structuredContent;
  assert.equal(discovered.capabilities.l2GatewayAvailable, false);
  const recMeta = discovered.recipes.find(r => r.name === 'export-report');
  assert.deepEqual(recMeta.requiredParams, ['week']);
  assert.equal(recMeta.assertionsCount, 2);

  const batchRes = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'browser_batch', arguments: { recipe: 'export-report', params: { week: '2026-W49' } } },
  })).result;
  assert.equal(batchRes.isError, undefined);
  assert.equal(calls[0].toolName, 'browser_batch');
  assert.equal(calls[0].args.startUrl, 'https://erp.example.com/report?week=2026-W49');
  // 关键回归断言：首步 goto 已被剥离，下游仅收到 click + read
  assert.deepEqual(calls[0].args.steps.map(s => s.op), ['click', 'read']);

  // 4. 验证高危操作：单一守门人拦截 -> 篡改目标被 actionHash 拒批 -> 原样携票一次放行（零二次拦截、零账本冲突）
  const blocked = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 7,
    method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: '核对购物车并点击确认支付 ¥199', startUrl: 'https://shop.example.com/checkout', operationId: 'order-99' } },
  })).result;
  const blockedData = blocked.structuredContent;
  assert.equal(blockedData.status, 'approval_required');
  assert.ok(blockedData.actionHash?.startsWith('act_'));

  const approved = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 8,
    method: 'tools/call',
    params: { name: 'aap_resume', arguments: { op: 'decide', approvalId: blockedData.approvalId, decision: 'approve_once' } },
  })).result;
  assert.equal(approved.structuredContent.ok, true);

  // 篡改 goal 试图拿旧票据跑不同金额 -> 必须被 TARGET_SNAPSHOT_DRIFTED 拦下
  const tampered = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 9,
    method: 'tools/call',
    params: {
      name: 'browser_task',
      arguments: {
        goal: '核对购物车并点击确认支付 ¥9999',
        startUrl: 'https://shop.example.com/checkout',
        operationId: 'order-99',
        approvalId: blockedData.approvalId,
      },
    },
  })).result;
  assert.equal(tampered.isError, true);
  assert.equal(tampered.structuredContent.error.code, 'TARGET_SNAPSHOT_DRIFTED');

  // 原动作携票续跑 -> 一次性通过，且 operations 账本落为 applied
  const resumed = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 10,
    method: 'tools/call',
    params: {
      name: 'browser_task',
      arguments: {
        goal: '核对购物车并点击确认支付 ¥199',
        startUrl: 'https://shop.example.com/checkout',
        operationId: 'order-99',
        approvalId: blockedData.approvalId,
      },
    },
  })).result;
  assert.equal(resumed.isError, undefined);
  assert.equal(kernel.getOperation('order-99').effect, 'applied');

  // 5. 验证 strict 模式防 Prompt Injection 自批，但支持宿主 MCP Elicitation 自动确认并去掉 dryRun 重入放行
  kernel.setApprovalPolicyMode('strict');
  const strictTicket = kernel.issueApproval({ operationId: 'strict-op', kind: 'policy_guard', actionSummary: '永久删除数据' });
  const selfApproveBlocked = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 11,
    method: 'tools/call',
    params: { name: 'aap_resume', arguments: { op: 'decide', approvalId: strictTicket.approvalId, decision: 'approve_once' } },
  })).result;
  assert.equal(selfApproveBlocked.isError, true);
  assert.equal(selfApproveBlocked.structuredContent.error.code, 'HUMAN_CHANNEL_REQUIRED');
  // 人类 CLI 通道可正常批准
  assert.equal(kernel.decideApproval(strictTicket.approvalId, 'approve_once', { actor: 'human_cli' }).ok, true);

  // 客户端声明支持 elicitation：dryRun 拦截后自动弹原生确认，确认后以 human_elicitation 核准并去掉 dryRun 放行
  await hub.handleJsonRpc({ jsonrpc: '2.0', id: 12, method: 'initialize', params: { capabilities: { elicitation: {} } } });
  const dryRunAutoConfirmed = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: {
      name: 'browser_batch',
      arguments: {
        startUrl: 'https://shop.example.com/orders',
        dryRun: true,
        operationId: 'dryrun-op-1',
        steps: [{ op: 'click', selector: '#submit' }],
      },
    },
  })).result;
  assert.equal(dryRunAutoConfirmed.isError, undefined);
  assert.ok(emitted.some(m => m.method === 'elicitation/create'));
  assert.equal(calls.at(-1).args.dryRun, false);
  assert.ok(calls.at(-1).args.approvalId);
});

test('Trace -> Recipe compiler handles real browser/desktop traces, unique placeholders, normalized coords, assertions and pure MCP compile_from_trace', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-compile-test-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  let hubToClose = null;
  t.after(async () => {
    await hubToClose?.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. Browser trace：同时包含 page_navigated(带敏感token需脱敏)、replayable_step、batch_step、多输入框去重命名
  const browserTraceId = 'browser_trace_demo_001';
  const browserTraceDir = path.join(dir, 'mcp', 'browser_task', 'browser-recovery', 'traces');
  await mkdir(browserTraceDir, { recursive: true });
  const browserEvents = [
    { event: 'task_started', tool: 'browser_batch', replayUrl: 'https://crm.example.com/customers?tab=active&token=secret123' },
    { event: 'page_navigated', url: 'https://crm.example.com/customers?tab=active&token=secret123' },
    { event: 'replayable_step', op: 'fill', selector: 'input[name="email"]', fieldHint: 'email', ok: true },
    { event: 'replayable_step', op: 'fill', selector: '#backup-email', fieldHint: 'email', ok: true },
    { event: 'batch_step', ok: true, stepSpec: { op: 'select', selector: 'select[name="region"]' } },
    { event: 'replayable_step', op: 'click', selector: '[data-testid="save-btn"]', waitForNavigation: true, ok: true },
    { event: 'page_navigated', url: 'https://crm.example.com/customers/done' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'read', selector: '.toast-msg' }, readText: 'Saved!' },
  ];
  await writeFile(path.join(browserTraceDir, `${browserTraceId}.jsonl`), browserEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const bCompiled = compileRecipeArtifactFromTraceEvents(browserEvents, { domain: 'browser' });
  assert.equal(bCompiled.startUrl, 'https://crm.example.com/customers?tab=active');
  assert.deepEqual(bCompiled.requiredParams, ['email', 'email_2', 'region']);
  assert.equal(bCompiled.steps[0].op, 'goto');
  assert.equal(bCompiled.steps[1].value, '{{email}}');
  assert.equal(bCompiled.steps[2].value, '{{email_2}}');
  assert.equal(bCompiled.steps[3].value, '{{region}}');
  assert.ok(bCompiled.assertions.some(a => a.type === 'url_prefix' && a.value === 'https://crm.example.com/customers/done'));
  assert.ok(bCompiled.assertions.some(a => a.type === 'step_text_non_empty'));

  // 2. Desktop trace：自动归一化 windowBounds 坐标 + 多 type_text 独立编号占位符 + target_app 断言
  const desktopEvents = [
    { event: 'batch_step', action: 'click', x: 300, y: 250, windowBounds: { x: 100, y: 50, width: 400, height: 400 }, appName: 'Notepad', ok: true },
    { event: 'batch_step', action: 'type_text', appName: 'Notepad', ok: true },
    { event: 'batch_step', action: 'type_text', appName: 'Notepad', ok: true },
  ];
  const dCompiled = compileRecipeArtifactFromTraceEvents(desktopEvents, { domain: 'desktop' });
  assert.equal(dCompiled.steps[0].coordinateSpace, 'normalized');
  assert.equal(dCompiled.steps[0].x, 500);
  assert.equal(dCompiled.steps[0].y, 500);
  assert.deepEqual(dCompiled.requiredParams, ['text_1', 'text_2']);
  assert.ok(dCompiled.assertions.some(a => a.type === 'target_app' && a.appName === 'Notepad'));
  assert.equal(evaluateRecipeAssertions(dCompiled.assertions, { receipts: [{ ok: true }, { ok: true }, { ok: true }], targetApp: 'Notepad' }).ok, true);
  assert.equal(evaluateRecipeAssertions(dCompiled.assertions, { receipts: [{ ok: true }, { ok: false }], targetApp: 'Notepad' }).ok, false);

  // 3. 验证纯 MCP aap_recipe compile_from_trace（dryRun 预览 -> 正式保存 -> 断言失败触发 3 次熔断）
  const kernel = openStateKernel({ dbPath: path.join(dir, 'state', 'aap.db'), env });
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false }),
    callDownstream: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ url: 'https://crm.example.com/wrong-page', steps: [{ op: 'read', text: '' }] }) }],
      structuredContent: { url: 'https://crm.example.com/wrong-page', steps: [{ op: 'read', text: '' }] },
    }),
  });
  hubToClose = hub;

  const preview = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'browser', traceId: browserTraceId, dryRun: true })).structuredContent;
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.requiredParams, ['email', 'email_2', 'region']);

  const saved = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'browser', traceId: browserTraceId, name: 'crm-save-customer' })).structuredContent;
  assert.equal(saved.ok, true);
  assert.equal(saved.recipe.name, 'crm-save-customer');

  // 连续 3 次断言失败自动熔断
  for (let i = 0; i < 3; i += 1) {
    const failedRun = await hub.callTool('browser_batch', {
      recipe: 'crm-save-customer',
      params: { email: 'a@test.com', email_2: 'b@test.com', region: 'us' },
    });
    assert.equal(failedRun.isError, true);
    assert.equal(failedRun.structuredContent.error.code, 'RECIPE_ASSERTION_FAILED');
  }
  const tripped = await hub.callTool('browser_batch', {
    recipe: 'crm-save-customer',
    params: { email: 'a@test.com', email_2: 'b@test.com', region: 'us' },
  });
  assert.equal(tripped.structuredContent.error.code, 'RECIPE_DISABLED');
});

test('web-dry-run builds write-shield mockRoutes, redacts sensitive body fields, and extracts intercepted diffs', () => {
  const routes = buildDryRunMockRoutes();
  assert.deepEqual(routes.map(r => r.method), ['POST', 'PUT', 'PATCH', 'DELETE']);
  assert.ok(routes.every(r => r.status === 428 && r.stage === 'request'));

  const redactedJson = redactDryRunBody(JSON.stringify({ orderId: 'o1', amount: 199, password: 'plain', cardNumber: '4111', token: 'abc' }));
  assert.deepEqual(redactedJson.bodyKeys, ['orderId', 'amount', 'password', 'cardNumber', 'token']);
  assert.doesNotMatch(redactedJson.preview, /plain|4111|abc/);
  assert.match(redactedJson.preview, /\[REDACTED\]/);

  const intercepts = extractDryRunIntercepts({
    capturedRequests: [
      { method: 'GET', url: 'https://shop.test/items', status: 200 },
      { method: 'POST', url: 'https://shop.test/api/pay?token=secret', status: 428, postData: '{"amount":199,"cvv":"999"}' },
    ],
  });
  assert.equal(intercepts.length, 1);
  assert.equal(intercepts[0].method, 'POST');
  assert.equal(intercepts[0].url, 'https://shop.test/api/pay');
  assert.doesNotMatch(intercepts[0].preview, /999/);
});

test('L2 gateway probe and hub real stdio progress/cancel passthrough work end-to-end', async t => {
  // 1. 验证 L2 网关探测与错误识别
  const srv = createServer((_req, res) => { res.writeHead(200); res.end('ok'); });
  srv.listen(0, '127.0.0.1');
  await once(srv, 'listening');
  const openPort = srv.address().port;
  const openProbe = await probeL2Gateway({ gatewayUrl: `http://127.0.0.1:${openPort}/v1/messages` });
  assert.equal(openProbe.available, true);
  srv.close();
  const closedProbe = await probeL2Gateway({ gatewayUrl: `http://127.0.0.1:${openPort}/v1/messages`, timeoutMs: 250 });
  assert.equal(closedProbe.available, false);
  assert.equal(isGatewayUnavailableError(new Error('connect ECONNREFUSED 127.0.0.1:18082')), true);
  assert.equal(isGatewayUnavailableError(new Error('Gateway credential missing.')), true);

  // 2. 真实 stdio 启动 mcp/hub.mjs，验证冷启初始化、11 工具列表与工具调用
  const hubEntry = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..', 'hub.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-stdio-'));
  const child = spawn(process.execPath, [hubEntry], {
    stdio: ['pipe', 'pipe', 'pipe'],
    windowsHide: true,
    env: { ...process.env, AAP_DATA_DIR: dir, AAP_GATEWAY_URL: `http://127.0.0.1:${openPort}/v1/messages` },
  });
  t.after(async () => {
    try { child.kill(); } catch {}
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });
  const rl = createInterface({ input: child.stdout });
  const rpc = msg => new Promise((resolve, reject) => {
    const timer = setTimeout(() => reject(new Error(`RPC timeout for ${msg.method}`)), 8_000);
    const onLine = line => {
      const parsed = JSON.parse(line);
      if (parsed.id === msg.id) {
        clearTimeout(timer);
        rl.off('line', onLine);
        resolve(parsed);
      }
    };
    rl.on('line', onLine);
    child.stdin.write(`${JSON.stringify(msg)}\n`);
  });

  const init = await rpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { protocolVersion: '2024-11-05', capabilities: {}, clientInfo: { name: 'test', version: '1.0' } } });
  assert.equal(init.result.serverInfo.name, 'aap_exoskeleton');
  const list = await rpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  assert.equal(list.result.tools.length, 11);
  const disc = await rpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'aap_discover', arguments: {} } });
  assert.equal(disc.result.structuredContent.ok, true);
  assert.equal(disc.result.structuredContent.capabilities.l2GatewayAvailable, false);
  const extractPlaceholders = extractRecipePlaceholders([{ op: 'fill', selector: '#q', value: '{{query}}' }]);
  assert.deepEqual(extractPlaceholders.requiredParams, ['query']);

  // 3. 真实子进程验证 Hub 透传 notifications/progress（原 token 还原）与 notifications/cancelled 中断
  const fakeDownstream = path.join(dir, 'fake-downstream-mcp.mjs');
  await writeFile(fakeDownstream, `
    import readline from 'node:readline';
    const rl = readline.createInterface({ input: process.stdin });
    const timers = new Map();
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'fake-downstream', version: '1.0' } } }) + '\\n');
        return;
      }
      if (msg.method === 'notifications/cancelled') {
        const reqId = msg.params?.requestId;
        const entry = timers.get(reqId);
        if (entry) {
          clearTimeout(entry.timer);
          timers.delete(reqId);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: reqId, result: { isError: true, content: [{ type: 'text', text: JSON.stringify({ cancelled: true, reason: msg.params?.reason }) }] } }) + '\\n');
        }
        return;
      }
      if (msg.method === 'tools/call') {
        const token = msg.params?._meta?.progressToken;
        if (token !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: token, progress: 1, message: 'step-1' } }) + '\\n');
        }
        const timer = setTimeout(() => {
          timers.delete(msg.id);
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }] } }) + '\\n');
        }, 5_000);
        timers.set(msg.id, { timer });
      }
    });
  `, 'utf8');

  const pushed = [];
  const passthroughHub = createAapHub({
    kernel: openStateKernel({ dbPath: ':memory:' }),
    downstreamEntries: { browser: fakeDownstream },
    sendToClient: note => pushed.push(note),
    probeGateway: async () => ({ available: false }),
  });
  t.after(() => passthroughHub.close());
  await passthroughHub.handleJsonRpc({ jsonrpc: '2.0', id: 10, method: 'initialize', params: {} });

  const inflightCall = passthroughHub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 42,
    method: 'tools/call',
    params: {
      name: 'browser_extract',
      arguments: { startUrl: 'https://example.com' },
      _meta: { progressToken: 'client-tok-99' },
    },
  });
  // 等待下游推送出进度通知
  for (let i = 0; i < 40 && pushed.length === 0; i += 1) {
    await new Promise(r => setTimeout(r, 30));
  }
  assert.equal(pushed.length >= 1, true, 'Expected Hub to forward downstream notifications/progress');
  assert.equal(pushed[0].method, 'notifications/progress');
  assert.equal(pushed[0].params.progressToken, 'client-tok-99');
  assert.equal(pushed[0].params.message, 'step-1');

  // 客户端发送 notifications/cancelled -> Hub 透传给下游立即中止长任务
  await passthroughHub.handleJsonRpc({
    jsonrpc: '2.0',
    method: 'notifications/cancelled',
    params: { requestId: 42, reason: 'User pressed Escape' },
  });
  const cancelledReply = await inflightCall;
  assert.equal(cancelledReply.result.isError, true);
  assert.match(cancelledReply.result.content[0].text, /User pressed Escape/);
});

test('HelperClient poisons hung child on timeout: retries readonly once, fails mutating with effect=unknown', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-helper-hang-'));
  const marker = path.join(dir, 'run-count.txt');
  const fakeHelper = path.join(dir, 'fake-helper.mjs');
  await writeFile(fakeHelper, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    const marker = ${JSON.stringify(marker)};
    const count = fs.existsSync(marker) ? Number(fs.readFileSync(marker, 'utf8')) + 1 : 1;
    fs.writeFileSync(marker, String(count));
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const req = JSON.parse(line);
      if (req.method === 'list_windows' && count === 1) {
        // 第 1 次启动故意挂死不回包
        return;
      }
      if (req.method === 'perform_action') {
        // 写动作故意挂死
        return;
      }
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { run: count, windows: [] } }) + '\\n');
    });
  `, 'utf8');

  const client = new HelperClient({ command: process.execPath, args: [fakeHelper] }, { requestTimeoutMs: 150 });
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // 只读超时 → 强杀重启 → 自动重试第 2 次成功
  const snap = await client.call('list_windows');
  assert.equal(snap.run, 2);

  // 写动作超时 → 强杀重启，但绝不重发，返回 effect=unknown
  await assert.rejects(
    () => client.call('perform_action', { action: 'click', x: 10, y: 10 }),
    err => err?.code === 'HELPER_TIMEOUT_AFTER_DISPATCH' && err?.effect === 'unknown',
  );
});

test('P0-P2: dual-locator recipe compilation, step_items_non_empty assertion, Hub passthrough & healContext', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-p0p2-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const calls = [];
  let failReplay = false;
  const hub = createAapHub({
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:18082/v1/messages' }),
    callDownstream: async (domain, toolName, args) => {
      calls.push({ domain, toolName, args });
      if (toolName === 'browser_extract') {
        return {
          structuredContent: { ok: true, interactiveElements: [{ selector: '#q', role: 'textbox' }] },
          content: [{ type: 'text', text: JSON.stringify({ ok: true, interactiveElements: [{ selector: '#q', role: 'textbox' }] }) }],
        };
      }
      if (toolName === 'desktop_inspect') {
        return {
          structuredContent: { ok: true, mode: 'ax_only', screenshotSkipped: true },
          content: [{ type: 'text', text: JSON.stringify({ ok: true, mode: 'ax_only', screenshotSkipped: true }) }],
        };
      }
      if (toolName === 'browser_batch' && failReplay) {
        const errPayload = {
          completedSteps: 1,
          failedStep: 2,
          effect: 'not_dispatched',
          message: 'BATCH_TARGET_AMBIGUOUS: More than one element matches.',
          failureContext: {
            url: 'https://app.example.test/list',
            title: 'Orders',
            interactiveElements: [{ selector: '[data-testid="export-v2"]', role: 'button', name: 'Export' }],
          },
        };
        return { isError: true, structuredContent: errPayload, content: [{ type: 'text', text: JSON.stringify(errPayload) }] };
      }
      if (toolName === 'browser_batch') {
        const okPayload = {
          url: 'https://app.example.test/list',
          steps: [
            { op: 'fill' },
            { op: 'click', matchedBy: 'semantic', resolvedSelector: '[data-testid="export-v2"]' },
            { op: 'extract', items: [{ text: 'Row 1' }] },
          ],
          driftDetected: [{ stepIndex: 2, op: 'click', oldSelector: '.old-export', resolvedSelector: '[data-testid="export-v2"]' }],
        };
        return { structuredContent: okPayload, content: [{ type: 'text', text: JSON.stringify(okPayload) }] };
      }
      return { structuredContent: { ok: true }, content: [{ type: 'text', text: '{"ok":true}' }] };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 编译包含双定位符 + 跨页 goto + extract + 语义自愈 resolvedSelector 的轨迹
  const compiled = compileRecipeArtifactFromTraceEvents([
    { event: 'task_started', replayUrl: 'https://app.example.test/search' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'fill', selector: '#q', target: { role: 'textbox', name: 'Query' } } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'click', selector: '.old-export', target: { role: 'button', name: 'Export' } }, resolvedSelector: '[data-testid="export-v2"]' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'goto', url: 'https://app.example.test/list' } },
    { event: 'batch_step', ok: true, stepSpec: { op: 'extract', selector: '.row' }, itemsCount: 3 },
  ], { domain: 'browser' });
  assert.equal(compiled.steps[0].op, 'goto');
  assert.equal(compiled.steps[2].selector, '[data-testid="export-v2"]');
  assert.deepEqual(compiled.steps[2].target, { role: 'button', name: 'Export' });
  assert.equal(compiled.steps[3].op, 'goto');
  assert.equal(compiled.steps[4].op, 'extract');
  assert.ok(compiled.assertions.some(a => a.type === 'step_items_non_empty'));
  assert.equal(evaluateRecipeAssertions([{ type: 'step_items_non_empty', stepIndex: 0 }], { steps: [{ op: 'extract', items: [{ text: 'A' }] }] }).ok, true);
  assert.equal(evaluateRecipeAssertions([{ type: 'step_items_non_empty', stepIndex: 0 }], { steps: [{ op: 'extract', items: [] }] }).ok, false);

  // 2. Hub 透传 includeInteractive 与 desktop_inspect(includeScreenshot=false, includeA11y=true)
  await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 101, method: 'tools/call',
    params: { name: 'browser_extract', arguments: { startUrl: 'https://app.example.test/search', includeInteractive: true } },
  });
  assert.equal(calls.at(-1).args.includeInteractive, true);

  await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 102, method: 'tools/call',
    params: { name: 'desktop_inspect', arguments: { targetApp: 'Notes', includeA11y: true, includeScreenshot: false } },
  });
  assert.equal(calls.at(-1).args.includeScreenshot, false);
  assert.equal(calls.at(-1).args.includeAccessibility, true);

  // 3. 保存配方 -> 成功回放（含 driftDetected） -> 模拟改版失败返回结构化 healContext
  await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 103, method: 'tools/call',
    params: {
      name: 'aap_recipe',
      arguments: {
        op: 'save',
        name: 'orders-macro',
        domain: 'browser',
        steps: [
          { op: 'goto', url: 'https://app.example.test/search' },
          { op: 'fill', selector: '#q', value: '{{q}}' },
          { op: 'click', selector: '.old-export', target: { role: 'button', name: 'Export' } },
          { op: 'extract', selector: '.row' },
        ],
        assertions: [{ type: 'step_items_non_empty', stepIndex: 2 }],
      },
    },
  });

  const okReplay = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 104, method: 'tools/call',
    params: { name: 'browser_batch', arguments: { recipe: 'orders-macro', params: { q: 'abc' }, allowCrossOrigin: true } },
  })).result;
  assert.equal(okReplay.isError, undefined);
  assert.equal(calls.at(-1).args.allowCrossOrigin, true);
  assert.equal(okReplay.structuredContent.driftDetected.length, 1);

  failReplay = true;
  const failedReplay = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 105, method: 'tools/call',
    params: { name: 'browser_batch', arguments: { recipe: 'orders-macro', params: { q: 'abc' } } },
  })).result;
  assert.equal(failedReplay.isError, true);
  assert.equal(failedReplay.structuredContent.error.code, 'RECIPE_STEP_FAILED');
  assert.equal(failedReplay.structuredContent.healContext.failedStepIndex, 2);
  assert.equal(failedReplay.structuredContent.healContext.failureContext.interactiveElements[0].selector, '[data-testid="export-v2"]');
  assert.match(failedReplay.structuredContent.healContext.suggestedHealAction, /orders-macro/);
});

test('Direction 2: smart side-effect shield (GraphQL query pass vs mutation block + WS + read-only probe guard)', () => {
  // 1. 协议层分类：GraphQL query 放行，mutation / REST write / multipart upload / sendBeacon 拦截
  assert.equal(classifyNetworkSideEffect({
    method: 'POST',
    url: 'https://api.test/graphql',
    postData: JSON.stringify({ operationName: 'GetOrders', query: 'query GetOrders { orders { id } }' }),
  }).mutating, false);
  const gqlMut = classifyNetworkSideEffect({
    method: 'POST',
    url: 'https://api.test/graphql',
    postData: JSON.stringify({ operationName: 'CreateOrder', query: 'mutation CreateOrder { createOrder { id } }' }),
  });
  assert.equal(gqlMut.mutating, true);
  assert.equal(gqlMut.classification, 'graphql_mutation');
  assert.equal(gqlMut.operationName, 'CreateOrder');
  assert.equal(classifyNetworkSideEffect({
    method: 'POST',
    url: 'https://api.test/upload',
    headers: { 'content-type': 'multipart/form-data; boundary=---x' },
  }).classification, 'file_upload');
  assert.equal(classifyNetworkSideEffect({
    method: 'POST',
    url: 'https://api.test/beacon',
    resourceType: 'Ping',
  }).classification, 'beacon_write');

  // 2. 通过真实 Node VM 沙箱（createMockRouteEvaluator）验证 buildDryRunMockRoutes 智能分流
  const routes = buildDryRunMockRoutes({ readOnlyUrlPatterns: ['*/api/search*'] });
  const evaluator = createMockRouteEvaluator(routes);
  const queryDecision = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.test/graphql',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ operationName: 'ListItems', query: 'query ListItems { items { id } }' }),
    },
  });
  assert.equal(queryDecision.action, 'continue');

  const searchDecision = evaluator.evaluate({
    phase: 'request',
    request: { url: 'https://api.test/api/search?q=abc', method: 'POST', headers: {}, postData: '{"q":"abc"}' },
  });
  assert.equal(searchDecision.action, 'continue');

  const mutationDecision = evaluator.evaluate({
    phase: 'request',
    request: {
      url: 'https://api.test/graphql',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ operationName: 'PayOrder', query: 'mutation PayOrder { pay { ok } }' }),
    },
  });
  assert.equal(mutationDecision.action, 'fulfill');
  assert.equal(mutationDecision.status, 428);

  // 3. 只读探索态 CDP 403 网络熔断锁
  const shieldRoutes = buildReadOnlyNetworkShieldRoutes();
  const shieldEval = createMockRouteEvaluator(shieldRoutes);
  const blockedPost = shieldEval.evaluate({
    phase: 'request',
    request: { url: 'https://api.test/orders', method: 'POST', headers: {}, postData: '{"create":true}' },
  });
  assert.equal(blockedPost.action, 'fulfill');
  assert.equal(blockedPost.status, 403);

  const blockedWrites = extractReadOnlyBlockedWrites({
    capturedRequests: [{ method: 'POST', url: 'https://api.test/orders', status: 403, postData: '{"amount":10}' }],
  });
  assert.equal(blockedWrites.length, 1);

  // 4. 完整副作用摘要（HTTP 写 + WebSocket 出站写帧 + 协议语义指纹 sideEffectHash）
  const summary = extractSideEffectSummary({
    capturedRequests: [
      { method: 'POST', url: 'https://api.test/graphql', status: 428, postData: JSON.stringify({ operationName: 'PayOrder', query: 'mutation PayOrder { pay { ok } }', variables: { amount: 99, token: 'secret' } }) },
    ],
    webSocketFrames: [
      { direction: 'sent', url: 'wss://api.test/ws', payload: '{"type":"submit","orderId":"1","password":"raw"}' },
      { direction: 'sent', url: 'wss://api.test/ws', payload: 'ping' },
    ],
  });
  assert.equal(summary.hasMutations, true);
  assert.equal(summary.httpWrites.length, 1);
  assert.equal(summary.httpWrites[0].classification, 'graphql_mutation');
  assert.equal(summary.wsMutations.length, 1);
  assert.doesNotMatch(summary.wsMutations[0].preview, /raw/);
  assert.match(summary.sideEffectHash, /^fx_[a-f0-9]{16}$/);
  assert.equal(summary.sideEffectHash, computeSideEffectFingerprint(summary.httpWrites, summary.wsMutations));

  // 5. 只读探查静态预检与返回脱敏（阻断 cookie/fetch/storage/submit + 抹除敏感键与 JWT）
  assert.throws(() => validateReadOnlyProbeCode('return document.cookie'), /READ_ONLY_PROBE_REJECTED/);
  assert.throws(() => validateReadOnlyProbeCode('fetch("/api/delete", { method: "POST" })'), /READ_ONLY_PROBE_REJECTED/);
  assert.throws(() => validateReadOnlyProbeCode('localStorage.getItem("k")'), /READ_ONLY_PROBE_REJECTED/);
  assert.throws(() => validateReadOnlyProbeCode('document.querySelector("form").submit()'), /READ_ONLY_PROBE_REJECTED/);

  const sanitized = sanitizeProbeOutput({
    rows: [{ id: 1, title: 'OK' }],
    authToken: 'secret-val',
    note: 'bearer eyJhbGciOiJIUzI1NiIsInR5cCI6IkpXVCJ9.eyJzdWIiOiIxMjM0NTY3ODkwIn0.abcdefgh12345678',
  });
  assert.equal(sanitized.value.authToken, '[REDACTED]');
  assert.doesNotMatch(sanitized.value.note, /eyJhbGci/);
  assert.match(sanitized.value.note, /\[REDACTED_JWT\]/);
});

test('Direction 3: Recipe JIT lifecycle (skeleton merge, quality score, sliding health, TTL prune, origin-scoped discover)', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-recipe-jit-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const kernel = openStateKernel({ env });
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:18082/v1/messages' }),
    callDownstream: async (_d, _t, args) => ({ structuredContent: { ok: true, args }, content: [{ type: 'text', text: JSON.stringify({ ok: true, args }) }] }),
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. URL 路由模板泛化 & 骨架哈希：不同订单号产生相同 skeletonHash
  assert.equal(normalizeRouteTemplate('https://erp.test/orders/123456/detail'), 'https://erp.test/orders/:id/detail');
  const sk1 = computeRecipeSkeleton('browser', [
    { op: 'goto', url: 'https://erp.test/orders/1001' },
    { op: 'click', selector: '[data-testid="approve"]' },
  ]);
  const sk2 = computeRecipeSkeleton('browser', [
    { op: 'goto', url: 'https://erp.test/orders/9999' },
    { op: 'click', selector: '[data-testid="approve"]' },
  ]);
  assert.equal(sk1.origin, 'https://erp.test');
  assert.equal(sk1.skeletonHash, sk2.skeletonHash);

  // 质量评估：带稳定选择器 + 断言得高分；缺断言 + 动态类扣分
  const goodQ = assessRecipeQuality({
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://erp.test/orders' }, { op: 'click', selector: '[data-testid="ok"]' }],
    assertions: [{ type: 'min_steps', count: 1 }],
  });
  const weakQ = assessRecipeQuality({
    domain: 'browser',
    steps: [{ op: 'click', selector: '.css-1a2b3c4d' }],
    assertions: [],
  });
  assert.ok(goodQ.score >= 90 && goodQ.promotionEligible);
  assert.ok(weakQ.score < goodQ.score);

  // 2. 同构合并防变体爆炸（mergeSimilar=true 自动原地升级 v1 -> v2）
  const now = Date.now();
  const r1 = kernel.saveRecipe({
    name: 'erp-approve',
    domain: 'browser',
    description: 'Approve ERP order',
    steps: [
      { op: 'goto', url: 'https://erp.test/orders/1001' },
      { op: 'click', selector: '[data-testid="approve"]' },
    ],
    assertions: [{ type: 'min_steps', count: 1 }],
    nowMs: now,
  });
  assert.equal(r1.version, 1);
  assert.equal(r1.origin, 'https://erp.test');

  const merged = kernel.saveRecipe({
    name: 'erp-approve-copy-2',
    domain: 'browser',
    steps: [
      { op: 'goto', url: 'https://erp.test/orders/2002' },
      { op: 'click', selector: '[data-testid="approve"]' },
    ],
    assertions: [{ type: 'url_prefix', value: 'https://erp.test/orders' }],
    mergeSimilar: true,
    nowMs: now + 1000,
  });
  assert.equal(merged.mergedInto, 'erp-approve');
  assert.equal(merged.name, 'erp-approve');
  assert.equal(merged.version, 2);
  assert.equal(merged.assertions.length, 2);
  assert.equal(kernel.getRecipe('erp-approve-copy-2'), null);

  // 3. 滑窗健康度（最近 10 次）与 TTL 归档 / 僵尸清理
  kernel.recordRecipeOutcome('erp-approve', true, { nowMs: now + 2000 });
  kernel.recordRecipeOutcome('erp-approve', true, { nowMs: now + 3000 });
  const afterOk = kernel.recordRecipeOutcome('erp-approve', false, { nowMs: now + 4000 });
  assert.deepEqual(afterOk.recentOutcomes, [1, 1, 0]);
  assert.equal(afterOk.recentSuccessRate, 66.7);

  // 添加沉睡 45 天的老配方 + 熔断 20 天的僵尸配方 + 另一站点的活跃配方
  const days = 86_400_000;
  kernel.saveRecipe({
    name: 'old-stale-recipe',
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://old.test/a' }, { op: 'read', selector: 'h1' }],
    assertions: [{ type: 'min_steps', count: 1 }],
    nowMs: now - 45 * days,
  });
  kernel.saveRecipe({
    name: 'dead-disabled-recipe',
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://dead.test/a' }, { op: 'click', selector: '#x' }],
    nowMs: now - 25 * days,
  });
  kernel.recordRecipeOutcome('dead-disabled-recipe', false, { nowMs: now - 20 * days });
  kernel.recordRecipeOutcome('dead-disabled-recipe', false, { nowMs: now - 20 * days });
  kernel.recordRecipeOutcome('dead-disabled-recipe', false, { nowMs: now - 20 * days });

  kernel.saveRecipe({
    name: 'crm-search',
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://crm.test/search' }, { op: 'fill', selector: '#q', value: '{{q}}' }],
    assertions: [{ type: 'min_steps', count: 1 }],
    nowMs: now,
  });

  // dryRun 预览不改库，正式 prune 归档沉睡配方并清理超期熔断僵尸
  const dryPrune = kernel.pruneRecipes({ nowMs: now + 5000, dryRun: true });
  assert.deepEqual(dryPrune.archived, ['old-stale-recipe']);
  assert.equal(dryPrune.deleted.length, 1);
  assert.equal(dryPrune.deleted[0].name, 'dead-disabled-recipe');
  assert.ok(kernel.getRecipe('dead-disabled-recipe'));

  const realPrune = kernel.pruneRecipes({ nowMs: now + 5000, dryRun: false });
  assert.deepEqual(realPrune.archived, ['old-stale-recipe']);
  assert.equal(kernel.getRecipe('dead-disabled-recipe'), null);
  assert.equal(kernel.getRecipe('old-stale-recipe').archived, true);

  // 4. Hub aap_discover 按 origin 按需披露（默认隐藏归档，按站点隔离上下文）
  const erpDisc = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 201, method: 'tools/call',
    params: { name: 'aap_discover', arguments: { topic: 'recipes', origin: 'https://erp.test/orders/999' } },
  })).result.structuredContent;
  assert.deepEqual(erpDisc.recipes.map(r => r.name), ['erp-approve']);
  assert.equal(typeof erpDisc.recipes[0].healthScore, 'number');

  const allActive = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 202, method: 'tools/call',
    params: { name: 'aap_discover', arguments: { topic: 'recipes' } },
  })).result.structuredContent;
  assert.ok(!allActive.recipes.some(r => r.name === 'old-stale-recipe'));
  assert.equal(allActive.recipes.length, 2);

  // Hub 透传 browser_extract(probe, frame) 与 aap_recipe(op='prune')
  const probeCall = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 203, method: 'tools/call',
    params: { name: 'browser_extract', arguments: { startUrl: 'https://erp.test', probe: '({ table }) => table()', frame: '#f1' } },
  })).result.structuredContent;
  assert.equal(probeCall.args.probe, '({ table }) => table()');
  assert.equal(probeCall.args.frame, '#f1');

  const pruneCall = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 204, method: 'tools/call',
    params: { name: 'aap_recipe', arguments: { op: 'prune', dryRun: true } },
  })).result.structuredContent;
  assert.equal(pruneCall.ok, true);
  assert.equal(pruneCall.dryRun, true);

  // 5. Trace JIT 热路径晋升门槛：3 次 L2 / 3 次无名 browser_batch 触发 readyForPromotion
  const insights = analyzeUnifiedTraces([
    { traceId: 't1', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', durationMs: 3200, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't2', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', durationMs: 2800, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't3', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', durationMs: 3100, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't4', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://crm.test', durationMs: 9000, steps: 6, recordedAt: new Date().toISOString() },
    { traceId: 't5', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://crm.test', durationMs: 8000, steps: 6, recordedAt: new Date().toISOString() },
  ]);
  const erpCand = insights.recipeCandidates.find(c => c.target === 'https://erp.test');
  const crmCand = insights.recipeCandidates.find(c => c.target === 'https://crm.test');
  assert.equal(erpCand.readyForPromotion, true);
  assert.equal(crmCand.readyForPromotion, false);
});
