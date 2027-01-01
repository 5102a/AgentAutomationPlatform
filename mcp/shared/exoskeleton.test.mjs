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
import { acquireCrossProcessLease, reclaimStaleLock, sweepStaleLeases } from './cross-process-lease.mjs';
import { atomicWriteJson, mergePreservingEnvelope, readJsonlTolerant, readVersionedJson } from './atomic-fs.mjs';
import { pruneExpiredArtifacts, rotateJsonlIfOversized } from './artifact-gc.mjs';
import { isGatewayUnavailableError, probeL2Gateway } from './gateway-auth.mjs';
import { callAnthropicMessages, createAnthropicSseAccumulator, destroySharedMessageAgents } from './messages-client.mjs';
import {
  compileRecipeArtifactFromTraceEvents,
  compileRecipeFromTraceEvents,
  computeActionFingerprint,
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
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages', reason: 'ECONNREFUSED' }),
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
      if (toolName === 'browser_task' && args.dryRun === true) {
        const ticket = kernel.issueApproval({
          operationId: args.operation?.id || 'dryrun-op-1',
          kind: 'dry_run_guard',
          actionSummary: 'Web Dry-Run 拦截 POST /api/orders',
          riskLevel: 'high',
          requireHumanChannel: true,
        });
        const payload = {
          status: 'approval_required',
          dryRun: true,
          operationId: args.operation?.id || 'dryrun-op-1',
          approvalId: ticket.approvalId,
          requiresHumanChannel: true,
          interceptedRequests: [{ method: 'POST', url: 'https://shop.example.com/api/orders', bodyKeys: ['amount'] }],
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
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
      const resPayload = {
        ok: true,
        completedSteps: (args.steps || []).length,
        receipts: (args.steps || []).map(s => ({ ok: true, action: s.action })),
      };
      return { content: [{ type: 'text', text: JSON.stringify(resPayload) }], structuredContent: resPayload };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 验证 initialize + tools/list：9 工具（浏览器统一仅暴露 L2 browser_task，不含 browser_extract/browser_batch），总 Schema < 5KB
  const initReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initReply.result.serverInfo.name, 'aap_exoskeleton');
  const listedReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools = listedReply.result.tools;
  assert.equal(tools.length, 10);
  const toolNames = tools.map(item => item.name);
  assert.equal(toolNames.includes('browser_extract'), false);
  assert.equal(toolNames.includes('browser_batch'), false);
  assert.equal(toolNames.includes('browser_task'), true);
  const headerOps = tools.find(t => t.name === 'browser_headers').inputSchema.properties.op.enum;
  for (const op of ['import', 'export', 'import_json', 'export_json', 'import_curl', 'export_curl']) assert.ok(headerOps.includes(op));
  const schemaBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  assert.ok(schemaBytes < 5_000, `Expected compact Hub schema < 5KB, got ${schemaBytes}B`);
  const desktopBatchTool = tools.find(item => item.name === 'desktop_batch');
  assert.ok(desktopBatchTool.inputSchema.properties.operationId && desktopBatchTool.inputSchema.properties.approvalId);

  // 已移除的浏览器分层工具返回 UNKNOWN_TOOL
  for (const removedTool of ['browser_extract', 'browser_batch']) {
    const rejected = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 200, method: 'tools/call', params: { name: removedTool, arguments: {} } })).result;
    assert.equal(rejected.isError, true);
    assert.equal(rejected.structuredContent.error.code, 'UNKNOWN_TOOL');
  }

  // 2. 验证按需披露高级参数文档（含 browser.dry_run）
  const dryRunDoc = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'aap_discover', arguments: { topic: 'browser.dry_run' } } })).result;
  assert.match(dryRunDoc.content[0].text, /dryRun/);

  // 3. 验证纯 MCP aap_recipe save + aap_discover 暴露 paramsSchema + desktop_batch 配方回放与断言校验
  const savedReply = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 4,
    method: 'tools/call',
    params: {
      name: 'aap_recipe',
      arguments: {
        op: 'save',
        name: 'export-desktop-report',
        domain: 'desktop',
        description: 'Export weekly report',
        steps: [
          { action: 'focus_app', appName: 'Notes' },
          { action: 'type_text', text: '{{week}}' },
        ],
        assertions: [
          { type: 'min_steps', count: 2 },
          { type: 'target_app', appName: 'Notes' },
        ],
      },
    },
  })).result;
  assert.equal(savedReply.isError, undefined);

  const discovered = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 5, method: 'tools/call', params: { name: 'aap_discover', arguments: {} } })).result.structuredContent;
  assert.equal(discovered.capabilities.l2GatewayAvailable, false);
  const recMeta = discovered.recipes.find(r => r.name === 'export-desktop-report');
  assert.deepEqual(recMeta.requiredParams, ['week']);
  assert.equal(recMeta.assertionsCount, 2);

  const batchRes = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'desktop_batch', arguments: { recipe: 'export-desktop-report', targetApp: 'Notes', params: { week: '2026-W49' } } },
  })).result;
  assert.equal(batchRes.isError, undefined);
  assert.equal(calls[0].toolName, 'desktop_batch');
  assert.equal(calls[0].args.steps[1].text, '2026-W49');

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

  // 客户端声明支持 elicitation：browser_task dryRun 拦截后自动弹原生确认，确认后以 human_elicitation 核准并去掉 dryRun 放行
  await hub.handleJsonRpc({ jsonrpc: '2.0', id: 12, method: 'initialize', params: { capabilities: { elicitation: {} } } });
  const dryRunAutoConfirmed = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 13,
    method: 'tools/call',
    params: {
      name: 'browser_task',
      arguments: {
        goal: '提交当前订单',
        startUrl: 'https://shop.example.com/orders',
        dryRun: true,
        operationId: 'dryrun-op-1',
      },
    },
  })).result;
  assert.equal(dryRunAutoConfirmed.isError, undefined);
  assert.ok(emitted.some(m => m.method === 'elicitation/create'));
  assert.equal(calls.at(-1).args.dryRun, false);
  assert.ok(calls.at(-1).args.approvalId);

  for (const [args, expected] of [[{}, {}], [{ promptPermissions: false }, {}], [{ promptPermissions: true }, { promptPermissions: true }]]) {
    await hub.handleJsonRpc({
      jsonrpc: '2.0', id: 201, method: 'tools/call',
      params: { name: 'aap_discover', arguments: { topic: 'windows', ...args } },
    });
    assert.deepEqual(calls.at(-1), { kind: 'desktop', toolName: 'desktop_windows', args: expected });
  }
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

  // 3. 验证纯 MCP aap_recipe compile_from_trace（dryRun 预览 -> 正式保存 -> desktop_batch 断言失败触发 3 次熔断）
  const desktopTraceId = 'desktop_trace_demo_001';
  const desktopTraceDir = path.join(dir, 'mcp', 'computer_use', 'traces');
  await mkdir(desktopTraceDir, { recursive: true });
  await writeFile(path.join(desktopTraceDir, `${desktopTraceId}.jsonl`), desktopEvents.map(e => JSON.stringify(e)).join('\n') + '\n', 'utf8');

  const kernel = openStateKernel({ dbPath: path.join(dir, 'state', 'aap.db'), env });
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false }),
    callDownstream: async () => ({
      content: [{ type: 'text', text: JSON.stringify({ receipts: [{ ok: true }, { ok: false }], completedSteps: 2 }) }],
      structuredContent: { receipts: [{ ok: true }, { ok: false }], completedSteps: 2 },
    }),
  });
  hubToClose = hub;

  const browserPreview = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'browser', traceId: browserTraceId, dryRun: true })).structuredContent;
  assert.equal(browserPreview.ok, true);
  assert.equal(browserPreview.dryRun, true);
  assert.ok(Array.isArray(browserPreview.steps) && browserPreview.steps.length >= 2);

  const savedBrowserRecipe = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'browser', traceId: browserTraceId, name: 'web-flow' })).structuredContent;
  assert.equal(savedBrowserRecipe.ok, true);
  assert.equal(savedBrowserRecipe.recipe.domain, 'browser');

  const recipeTopic = (await hub.callTool('aap_discover', { topic: 'browser.recipe' })).structuredContent;
  assert.equal(recipeTopic.topic, 'browser.recipe');
  assert.ok(recipeTopic.example.advanced.recipe);

  const visualTopic = (await hub.callTool('aap_discover', { topic: 'browser.visual' })).structuredContent;
  assert.equal(visualTopic.topic, 'browser.visual');
  assert.equal(visualTopic.example.visualFidelity, 'high');

  const preview = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'desktop', traceId: desktopTraceId, dryRun: true })).structuredContent;
  assert.equal(preview.ok, true);
  assert.equal(preview.dryRun, true);
  assert.deepEqual(preview.requiredParams, ['text_1', 'text_2']);

  const saved = (await hub.callTool('aap_recipe', { op: 'compile_from_trace', domain: 'desktop', traceId: desktopTraceId, name: 'notepad-save' })).structuredContent;
  assert.equal(saved.ok, true);
  assert.equal(saved.recipe.name, 'notepad-save');

  // 连续 3 次断言失败自动熔断
  for (let i = 0; i < 3; i += 1) {
    const failedRun = await hub.callTool('desktop_batch', {
      recipe: 'notepad-save',
      targetApp: 'WrongApp',
      params: { text_1: 'a', text_2: 'b' },
    });
    assert.equal(failedRun.isError, true);
    assert.equal(failedRun.structuredContent.error.code, 'RECIPE_ASSERTION_FAILED');
  }
  const tripped = await hub.callTool('desktop_batch', {
    recipe: 'notepad-save',
    targetApp: 'Notepad',
    params: { text_1: 'a', text_2: 'b' },
  });
  assert.equal(tripped.structuredContent.error.code, 'RECIPE_DISABLED');
});

test('browser_task transparent Recipe Fast-Path hits zero-LLM batch, falls back to L2 on drift, and blocks fallback on uncertain write', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-recipe-fastpath-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const kernel = openStateKernel({ dbPath: path.join(dir, 'state', 'aap.db'), env });
  const calls = [];
  let batchMode = 'ok';
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: true }),
    callDownstream: async (kind, toolName, args) => {
      calls.push({ kind, toolName, args });
      if (toolName === 'browser_batch') {
        if (batchMode === 'ok') {
          const payload = {
            ok: true,
            finalUrl: 'https://portal.example.test/orders',
            completedSteps: args.steps.length,
            steps: args.steps.map(s => ({ op: s.op, ok: true, text: s.op === 'read' ? 'PAID' : undefined })),
          };
          return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        }
        if (batchMode === 'drift') {
          const payload = {
            ok: false,
            effect: 'not_dispatched',
            failedStep: 0,
            error: { code: 'BATCH_TARGET_MISSING', message: 'Selector #search missing' },
          };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        }
        if (batchMode === 'uncertain') {
          const payload = {
            ok: false,
            dispatchUncertain: true,
            effect: 'unknown',
            error: { code: 'RECONCILIATION_REQUIRED', message: 'Write may have reached site', effect: 'unknown' },
          };
          return { isError: true, content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
        }
      }
      if (toolName === 'browser_task') {
        const payload = { ok: true, completed: true, answer: 'L2 self-healed order status: PAID', sources: [args.startUrl] };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      }
      return { content: [{ type: 'text', text: '{}' }], structuredContent: {} };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1) 保存浏览器确定性配方（首步带与 startUrl 相同的 goto，验证快路径自动去重）
  const saved = await hub.callTool('aap_recipe', {
    op: 'save',
    name: 'order-status-lookup',
    domain: 'browser',
    description: 'Query order status',
    steps: [
      { op: 'goto', url: 'https://portal.example.test/orders' },
      { op: 'fill', selector: '#search', value: '{{orderId}}' },
      { op: 'read', selector: '#status' },
    ],
    assertions: [{ type: 'url_prefix', value: 'https://portal.example.test/orders' }],
  });
  assert.equal(saved.isError, undefined);

  // 2) 快路径命中：零 LLM 直跑 browser_batch，首步重复 goto 被剔除，配方成功数 +1
  const hit = await hub.callTool('browser_task', {
    goal: 'Query order status',
    startUrl: 'https://portal.example.test/orders',
    advanced: { recipe: 'order-status-lookup', recipeParams: { orderId: 'ORD-42' } },
  });
  assert.equal(hit.isError, undefined);
  assert.equal(hit.structuredContent.executionPath, 'recipe_fast_path');
  assert.equal(hit.structuredContent.recipe, 'order-status-lookup');
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_batch');
  assert.equal(calls[0].args.steps.length, 2, 'redundant leading goto should be stripped');
  assert.equal(calls[0].args.steps[0].value, 'ORD-42');
  assert.equal(kernel.getRecipe('order-status-lookup').successCount, 1);

  // 3) DOM 漂移（无副作用失败）：自动降低配方健康分并在同一次调用内无缝回退 L2 自愈
  batchMode = 'drift';
  calls.length = 0;
  const healed = await hub.callTool('browser_task', {
    goal: 'Query order status',
    startUrl: 'https://portal.example.test/orders',
    advanced: { useRecipe: true, recipeParams: { orderId: 'ORD-43' } },
  });
  assert.equal(healed.isError, undefined);
  assert.equal(healed.structuredContent.executionPath, 'l2_after_recipe_fallback');
  assert.equal(healed.structuredContent.recipeFallback.recipe, 'order-status-lookup');
  assert.equal(healed.structuredContent.recipeFallback.reason, 'BATCH_TARGET_MISSING');
  assert.equal(calls.length, 2);
  assert.equal(calls[0].toolName, 'browser_batch');
  assert.equal(calls[1].toolName, 'browser_task');
  assert.match(calls[1].args.recoveryHint, /order-status-lookup/);
  assert.equal(kernel.getRecipe('order-status-lookup').failureStreak, 1);

  // 4) 不确定写失败：严禁自动回退 L2，防止双写事故
  batchMode = 'uncertain';
  calls.length = 0;
  const blocked = await hub.callTool('browser_task', {
    goal: 'Query order status',
    startUrl: 'https://portal.example.test/orders',
    advanced: { recipe: 'order-status-lookup', recipeParams: { orderId: 'ORD-44' } },
  });
  assert.equal(blocked.isError, true);
  assert.equal(blocked.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(calls.length, 1, 'must NOT fall back to L2 after an uncertain write');

  // A browser_batch binding is different from a browser_task binding. Never reserve both for one ID.
  const protectedArgs = {
    goal: 'Query order status', startUrl: 'https://portal.example.test/orders', operationId: 'bound-write',
    advanced: { recipe: 'order-status-lookup', recipeParams: { orderId: 'ORD-44' } },
  };
  calls.length = 0;
  batchMode = 'drift';
  await hub.callTool('browser_task', protectedArgs);
  assert.deepEqual(calls.map(c => c.toolName), ['browser_task']);
  assert.equal(calls[0].args.operation.id, protectedArgs.operationId);
  calls.length = 0;
  await hub.callTool('browser_task', { ...protectedArgs, operationId: 'batch-only',
    advanced: { ...protectedArgs.advanced, fallbackToL2: false } });
  assert.deepEqual(calls.map(c => c.toolName), ['browser_batch']);
  assert.equal(calls[0].args.operationId, 'batch-only');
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
  assert.equal(isGatewayUnavailableError(new Error('connect ECONNREFUSED 127.0.0.1:19999')), true);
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
  assert.equal(list.result.tools.length, 10);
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
    env: { ...process.env, AAP_DATA_DIR: dir },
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
      name: 'browser_task',
      arguments: { goal: 'inspect page', startUrl: 'https://example.com' },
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
      if (req.method === 'cancel') return;
      process.stdout.write(JSON.stringify({ event: 'helper_request', method: req.method, run: count }) + '\\n');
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

  // 注入手动定时器：确认请求已送达子进程后再显式触发超时，
  // 不与 Node 子进程冷启动耗时竞态，超时预算与重试语义仍由真实 HelperClient 判定。
  const timers = [];
  const manualTimers = {
    setTimeout(fn, ms) {
      const handle = { fn, ms, cleared: false };
      timers.push(handle);
      return handle;
    },
    clearTimeout(handle) {
      if (handle) handle.cleared = true;
    },
  };
  const client = new HelperClient(
    { command: process.execPath, args: [fakeHelper] },
    { requestTimeoutMs: 450, forceKillDelayMs: 80, timers: manualTimers },
  );
  const seen = [];
  const waiters = [];
  client.onEvent(event => {
    seen.push(event);
    for (let i = waiters.length - 1; i >= 0; i -= 1) {
      if (waiters[i].method === event.method && waiters[i].run === event.run) {
        waiters.splice(i, 1)[0].resolve();
      }
    }
  });
  const waitForRequest = (method, run) => {
    if (seen.some(event => event.method === method && event.run === run)) return Promise.resolve();
    return new Promise(resolve => waiters.push({ method, run, resolve }));
  };
  const fireNextTimeout = () => {
    const handle = timers.find(entry => !entry.cleared && !entry.fired);
    assert.ok(handle, 'expected a pending helper RPC timeout');
    handle.fired = true;
    handle.fn();
  };
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // 只读超时 → 强杀重启 → 自动重试第 2 次成功
  const pendingSnapshot = client.call('list_windows');
  await waitForRequest('list_windows', 1);
  assert.equal(timers.length, 1);
  assert.equal(timers[0].ms, 450);
  fireNextTimeout();
  const snap = await pendingSnapshot;
  assert.equal(snap.run, 2);
  assert.equal(timers.length, 2);
  assert.equal(timers[1].ms, 450);

  // 写动作超时 → 强杀重启，但绝不重发，返回 effect=unknown
  const pendingAction = client.call('perform_action', { action: 'click', x: 10, y: 10 });
  await waitForRequest('perform_action', 2);
  fireNextTimeout();
  await assert.rejects(
    () => pendingAction,
    err => err?.code === 'HELPER_TIMEOUT_AFTER_DISPATCH' && err?.effect === 'unknown',
  );
  assert.equal(Number(await readFile(marker, 'utf8')), 2, 'mutating timeout must not respawn or retry the helper');
});

test('HelperClient real-timer timeout poisons a warm hung child and never retries mutating calls', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-helper-real-timeout-'));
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
      if (req.method === 'cancel') return;
      if (req.method === 'perform_action') return;
      process.stdout.write(JSON.stringify({ id: req.id, ok: true, result: { run: count } }) + '\\n');
    });
  `, 'utf8');
  const client = new HelperClient(
    { command: process.execPath, args: [fakeHelper] },
    { requestTimeoutMs: 600, forceKillDelayMs: 80 },
  );
  t.after(async () => {
    await client.close();
    await rm(dir, { recursive: true, force: true }).catch(() => {});
  });

  // 先用宽松预算预热子进程，使超时计时开始时 Helper 已就绪，避免冷启动耗时影响。
  const health = await client.call('health', {}, { timeoutMs: 15_000 });
  assert.equal(health.run, 1);
  const started = performance.now();
  await assert.rejects(
    () => client.call('perform_action', { action: 'click', x: 10, y: 10 }),
    err => err?.code === 'HELPER_TIMEOUT_AFTER_DISPATCH' && err?.effect === 'unknown',
  );
  assert.ok(performance.now() - started >= 550, 'timeout should honor the configured request budget');
  assert.equal(Number(await readFile(marker, 'utf8')), 1, 'mutating timeout must not respawn or retry the helper');
});

test('P0-P2: dual-locator recipe compilation, step_items_non_empty assertion & Hub L2/Desktop passthrough', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-p0p2-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const calls = [];
  const hub = createAapHub({
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
    callDownstream: async (domain, toolName, args) => {
      calls.push({ domain, toolName, args });
      if (toolName === 'desktop_inspect') {
        return {
          structuredContent: { ok: true, mode: 'ax_only', screenshotSkipped: true },
          content: [{ type: 'text', text: JSON.stringify({ ok: true, mode: 'ax_only', screenshotSkipped: true }) }],
        };
      }
      return { structuredContent: { ok: true, args }, content: [{ type: 'text', text: JSON.stringify({ ok: true, args }) }] };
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

  // 2. Hub 透传 browser_task(advanced) 与 desktop_inspect(includeScreenshot=false, includeA11y=true)
  await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 101, method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: 'Search orders', startUrl: 'https://app.example.test/search', mode: 'readonly', advanced: { visualFidelity: 'high' } } },
  });
  assert.equal(calls.at(-1).toolName, 'browser_task');
  assert.equal(calls.at(-1).args.visualFidelity, 'high');

  await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 102, method: 'tools/call',
    params: { name: 'desktop_inspect', arguments: { targetApp: 'Notes', includeA11y: true, includeScreenshot: false } },
  });
  assert.equal(calls.at(-1).args.includeScreenshot, false);
  assert.equal(calls.at(-1).args.includeAccessibility, true);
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
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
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

  // Hub 透传 browser_task(advanced.lanePreset) 与 aap_recipe(op='prune')
  const taskCall = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 203, method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: '读取订单表', startUrl: 'https://erp.test', advanced: { lanePreset: 'canary' } } },
  })).result.structuredContent;
  assert.equal(taskCall.args.lanePreset, 'canary');

  const pruneCall = (await hub.handleJsonRpc({
    jsonrpc: '2.0', id: 204, method: 'tools/call',
    params: { name: 'aap_recipe', arguments: { op: 'prune', dryRun: true } },
  })).result.structuredContent;
  assert.equal(pruneCall.ok, true);
  assert.equal(pruneCall.dryRun, true);

  // 5. Trace JIT 热路径晋升门槛：3 次 L2 / 3 次无名 browser_batch 触发 readyForPromotion
  const insights = analyzeUnifiedTraces([
    { traceId: 't1', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', workflowHash: 'a'.repeat(64), durationMs: 3200, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't2', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', workflowHash: 'a'.repeat(64), durationMs: 2800, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't3', domain: 'browser', tool: 'browser_batch', status: 'ok', target: 'https://erp.test', workflowHash: 'a'.repeat(64), durationMs: 3100, steps: 4, recordedAt: new Date().toISOString() },
    { traceId: 't4', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://crm.test', durationMs: 9000, steps: 6, recordedAt: new Date().toISOString() },
    { traceId: 't5', domain: 'browser', tool: 'browser_task', status: 'ok', target: 'https://crm.test', durationMs: 8000, steps: 6, recordedAt: new Date().toISOString() },
  ]);
  const erpCand = insights.recipeCandidates.find(c => c.target === 'https://erp.test');
  const crmCand = insights.recipeCandidates.find(c => c.target === 'https://crm.test');
  assert.equal(erpCand.readyForPromotion, true);
  assert.equal(crmCand.readyForPromotion, false);
});

test('P0-P2 trace audit fixes: read-only probe supports IIFE & Hub downstream timeout aligns with L2 budget', async () => {
  const vm = await import('node:vm');
  const { buildReadOnlyProbeExpression } = await import('../browser_task/browser-readonly-probe.mjs');
  const { computeDownstreamTimeoutMs } = await import('./hub-stdio.mjs');

  assert.equal(computeDownstreamTimeoutMs(undefined, { defaultMs: 210_000 }), 210_000);
  assert.equal(computeDownstreamTimeoutMs(5_000, { defaultMs: 210_000 }), 15_000);
  assert.equal(computeDownstreamTimeoutMs(180_000, { defaultMs: 210_000 }), 200_000);
  assert.equal(computeDownstreamTimeoutMs(240_000, { defaultMs: 210_000 }), 260_000);

  const makeDoc = () => ({
    title: 'Probe Page',
    querySelectorAll: () => [],
    querySelector: () => null,
    getElementById: () => null,
  });
  const evalProbe = async code => {
    const expr = buildReadOnlyProbeExpression(code);
    const ctx = vm.createContext({ document: makeDoc(), globalThis: {} });
    ctx.globalThis.document = ctx.document;
    return await vm.runInContext(expr, ctx);
  };
  const iifeArrow = await evalProbe('(() => { const x = 21 * 2; return { ok: true, x }; })()');
  assert.deepEqual({ ...iifeArrow }, { ok: true, x: 42 });
  const iifeFn = await evalProbe('(function() { return document.title; })()');
  assert.equal(iifeFn, 'Probe Page');
  const normalFn = await evalProbe('() => ({ title: document.title })');
  assert.deepEqual({ ...normalFn }, { title: 'Probe Page' });
});

test('state-kernel P0/P1: pre-DDL SCHEMA_TOO_NEW, safe corruption vs busy handling, deny gate, non-empty snapshot_hash enforcement, regex validation & hasOwn rendering', async t => {
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-kernel-p0-'));
  let kernelToClose = null;
  t.after(async () => {
    kernelToClose?.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. SCHEMA_TOO_NEW must fail BEFORE altering/creating tables
  const futureDbPath = path.join(dir, 'future.db');
  const rawDb = new DatabaseSync(futureDbPath);
  rawDb.exec('CREATE TABLE kv_meta (key TEXT PRIMARY KEY, value_json TEXT NOT NULL, updated_at INTEGER NOT NULL);');
  rawDb.exec('CREATE TABLE recipes (name TEXT PRIMARY KEY, domain TEXT NOT NULL, steps_json TEXT NOT NULL);');
  rawDb.prepare("INSERT INTO kv_meta(key, value_json, updated_at) VALUES ('minReaderVersion', '99', 1)").run();
  rawDb.close();

  assert.throws(() => openStateKernel({ dbPath: futureDbPath }), err => err?.code === 'SCHEMA_TOO_NEW');
  // Verify old kernel did NOT mutate recipes table or create extra tables
  const inspectDb = new DatabaseSync(futureDbPath);
  const tablesAfter = inspectDb.prepare("SELECT name FROM sqlite_master WHERE type='table' ORDER BY name").all().map(r => r.name);
  const recipeColsAfter = inspectDb.prepare('PRAGMA table_info(recipes)').all().map(c => c.name);
  inspectDb.close();
  assert.deepEqual(tablesAfter, ['kv_meta', 'recipes']);
  assert.deepEqual(recipeColsAfter, ['name', 'domain', 'steps_json']);

  // 2. Truly corrupt file gets quarantined with random suffix and rebuilt cleanly
  const corruptDbPath = path.join(dir, 'corrupt.db');
  await writeFile(corruptDbPath, 'not a valid sqlite file at all', 'utf8');
  const recoveredKernel = openStateKernel({ dbPath: corruptDbPath });
  assert.equal(recoveredKernel.recoveredFromCorruption, true);
  recoveredKernel.close();
  const corruptFiles = (await readdir(dir)).filter(f => f.startsWith('corrupt.db.corrupt.'));
  assert.equal(corruptFiles.length, 1);
  assert.match(corruptFiles[0], /\.corrupt\.\d{8}T\d{6}Z\.[0-9a-f]{6}$/);

  // 2b. Healthy DB briefly locked by another process waits via busy_timeout (set BEFORE WAL) and is NEVER quarantined
  const busyDbPath = path.join(dir, 'busy.db');
  const seedKernel = openStateKernel({ dbPath: busyDbPath });
  seedKernel.saveRecipe({ name: 'keep-me', domain: 'desktop', steps: [{ action: 'wait', durationMs: 10 }] });
  seedKernel.close();
  const lockHolder = spawn(process.execPath, ['-e', `
    import { DatabaseSync } from 'node:sqlite';
    const db = new DatabaseSync(${JSON.stringify(busyDbPath)});
    db.exec('BEGIN EXCLUSIVE');
    process.stdout.write('LOCKED\\n');
    setTimeout(() => { db.exec('COMMIT'); db.close(); }, 350);
  `], { stdio: ['ignore', 'pipe', 'pipe'], windowsHide: true });
  await new Promise(resolve => {
    lockHolder.stdout.once('data', () => resolve());
  });
  const reopenedAfterBusy = openStateKernel({ dbPath: busyDbPath });
  assert.equal(reopenedAfterBusy.recoveredFromCorruption, false);
  assert.equal(reopenedAfterBusy.getRecipe('keep-me')?.name, 'keep-me');
  reopenedAfterBusy.close();
  await once(lockHolder, 'exit');
  assert.equal((await readdir(dir)).filter(f => f.startsWith('busy.db.corrupt.')).length, 0);

  // 3. Policy deny, UUID opId, regex validation, empty candidateHash blocked, hasOwn rendering
  const dbPath = path.join(dir, 'main.db');
  const kernel = openStateKernel({ dbPath });
  kernelToClose = kernel;

  assert.throws(
    () => kernel.upsertPolicyRule({ ruleId: 'bad-re', matchPattern: '[unclosed', action: 'deny' }),
    err => err?.code === 'INVALID_POLICY_PATTERN',
  );
  assert.throws(
    () => kernel.upsertPolicyRule({ ruleId: 'long-re', matchPattern: 'a'.repeat(501), action: 'deny' }),
    err => err?.code === 'INVALID_POLICY_PATTERN',
  );

  kernel.upsertPolicyRule({ ruleId: 'custom:deny-wire', domain: 'browser', matchPattern: 'wire\\s+transfer', action: 'deny', riskLevel: 'critical', description: '禁止大额电汇' });
  const denied = evaluatePolicyGate({ domain: 'browser', text: 'execute wire transfer now', kernel });
  assert.equal(denied.allowed, false);
  assert.equal(denied.code, 'POLICY_DENIED');
  assert.equal(denied.riskLevel, 'critical');
  assert.equal(denied.matchedRule?.ruleId, 'custom:deny-wire');

  const g1 = evaluatePolicyGate({ domain: 'browser', text: '确认支付 100', kernel });
  const g2 = evaluatePolicyGate({ domain: 'browser', text: '确认支付 100', kernel });
  assert.equal(g1.approvalRequired, true);
  assert.notEqual(g1.operationId, g2.operationId);
  assert.match(g1.operationId, /^op_[0-9a-f-]{12}$/);
  assert.match(g1.message, new RegExp(g1.operationId));
  assert.match(g1.message, new RegExp(g1.approvalId));

  // verifyAndConsumeApproval: non-empty snapshot_hash cannot be bypassed with empty candidateHash
  const ticket = kernel.issueApproval({ operationId: 'op-hash-1', actionSummary: 'Pay', snapshotHash: 'snap-expected' });
  assert.equal(kernel.decideApproval(ticket.approvalId, 'approve_once').ok, true);
  assert.equal(kernel.decideApproval(ticket.approvalId, 'reject').code, 'APPROVAL_ALREADY_DECIDED');
  const emptyBypass = kernel.verifyAndConsumeApproval({ operationId: 'op-hash-1', approvalId: ticket.approvalId });
  assert.equal(emptyBypass.ok, false);
  assert.equal(emptyBypass.code, 'TARGET_SNAPSHOT_DRIFTED');
  assert.equal(kernel.verifyAndConsumeApproval({ operationId: 'op-hash-1', approvalId: ticket.approvalId, currentSnapshotHash: 'snap-expected' }).ok, true);

  // renderRecipeSteps uses Object.hasOwn to block prototype chain keys
  assert.throws(
    () => renderRecipeSteps([{ op: 'fill', selector: '#x', value: '{{toString}}' }], {}),
    err => err?.code === 'RECIPE_PARAM_MISSING' && err?.param === 'toString',
  );
  assert.throws(
    () => renderRecipeSteps([{ op: 'fill', selector: '#x', value: '{{constructor}}' }], {}),
    err => err?.code === 'RECIPE_PARAM_MISSING' && err?.param === 'constructor',
  );
});

test('artifact-gc, atomic-fs, and cross-process-lease P0/P1 safety fixes', async t => {
  const { buildDefaultGcTargets } = await import('./artifact-gc.mjs');
  const { formatLeaseFilename, isLeaseStale, reclaimStaleLock } = await import('./cross-process-lease.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-shared-safety-'));
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. artifact-gc: refuse to clear non-empty file with 0 parsed lines, buildDefaultGcTargets({ env })
  const blanksFile = path.join(dir, 'blanks.jsonl');
  await writeFile(blanksFile, ' '.repeat(1024), 'utf8');
  const noTrunc = await rotateJsonlIfOversized(blanksFile, { maxBytes: 100, keepLines: 5 });
  assert.equal(noTrunc.rotated, false);
  assert.equal(noTrunc.beforeBytes, 1024);
  assert.equal((await readFile(blanksFile, 'utf8')).length, 1024);

  const envTargets = buildDefaultGcTargets({ env: { AAP_DATA_DIR: dir } });
  assert.ok(envTargets.some(x => x.dir.includes('traces')));

  // 2. atomic-fs: corrupt main file does not poison good .last-good; quarantine recovery writes back main file; SCHEMA_TOO_NEW on .last-good propagates
  const cfgPath = path.join(dir, 'state.json');
  await atomicWriteJson(cfgPath, { schemaVersion: 1, minReaderVersion: 1, ok: 'v1' });
  await atomicWriteJson(cfgPath, { schemaVersion: 1, minReaderVersion: 1, ok: 'v2' }, { backupLastGood: true });
  // Corrupt main file and attempt an atomicWriteJson: .last-good must remain valid JSON ('v1'), NOT corrupted text
  await writeFile(cfgPath, '{corrupted main', 'utf8');
  await atomicWriteJson(cfgPath, { schemaVersion: 1, minReaderVersion: 1, ok: 'v3' }, { backupLastGood: true });
  const backupAfterCorruptWrite = JSON.parse(await readFile(`${cfgPath}.last-good`, 'utf8'));
  assert.equal(backupAfterCorruptWrite.ok, 'v1');

  // Corrupt main file again and recover with quarantineOnCorrupt -> second read MUST succeed (not missing: true)
  await writeFile(cfgPath, '{broken again', 'utf8');
  const firstRecover = await readVersionedJson(cfgPath, { maxSupportedVersion: 1, quarantineOnCorrupt: true });
  assert.equal(firstRecover.ok, true);
  assert.equal(firstRecover.recoveredFromLastGood, true);
  const secondRead = await readVersionedJson(cfgPath, { maxSupportedVersion: 1 });
  assert.equal(secondRead.ok, true);
  assert.equal(secondRead.missing, undefined);
  assert.equal(secondRead.data.ok, 'v1');

  // SCHEMA_TOO_NEW on .last-good must NOT be swallowed as CORRUPT_JSON
  const futureCfg = path.join(dir, 'future-cfg.json');
  await writeFile(`${futureCfg}.last-good`, JSON.stringify({ schemaVersion: 5, minReaderVersion: 5, x: 1 }), 'utf8');
  await writeFile(futureCfg, '{corrupt', 'utf8');
  const tooNewFromBackup = await readVersionedJson(futureCfg, { maxSupportedVersion: 2, fallbackLastGood: true });
  assert.equal(tooNewFromBackup.ok, false);
  assert.equal(tooNewFromBackup.code, 'SCHEMA_TOO_NEW');

  // mergePreservingEnvelope deep merges nested plain objects & accepts schemaVersion alias
  const deepMerged = mergePreservingEnvelope(
    { schemaVersion: 3, minReaderVersion: 1, nested: { known: 'old', futureNested: { keep: 42 } } },
    { nested: { known: 'new' } },
    { schemaVersion: 2 },
  );
  assert.equal(deepMerged.schemaVersion, 3);
  assert.deepEqual(deepMerged.nested, { known: 'new', futureNested: { keep: 42 } });

  // 3. cross-process-lease: filename collision prevention, TOCTOU reclaim restore, in-place renew safety, 1.5s sweep grace, no bootBucket false stale
  assert.equal(formatLeaseFilename('desktop', 'physical'), 'desktop__physical.lease.json');
  assert.notEqual(formatLeaseFilename('s', 'a:b'), formatLeaseFilename('s', 'a_b'));

  // Legacy bootBucket mismatch must NOT falsely mark a live current-PID lease stale
  assert.equal(
    isLeaseStale({ leaseId: 'live-1', pid: process.pid, expiresAt: Date.now() + 60_000, bootBucket: 1 }).stale,
    false,
  );

  // reclaimStaleLock with wrong expectedLeaseId restores a live lock instead of deleting it
  const leaseDir = path.join(dir, 'leases');
  const liveLease = await acquireCrossProcessLease({ dir: leaseDir, scope: 'test', key: 'reclaim', ttlMs: 30_000 });
  const stolen = await reclaimStaleLock(liveLease.lockPath, 'some-old-lease-id');
  assert.equal(stolen, false);
  const restoredPayload = JSON.parse(await readFile(liveLease.lockPath, 'utf8'));
  assert.equal(restoredPayload.leaseId, liveLease.leaseId);

  // renew() succeeds while owned, and refuses without overwriting if replaced by another holder
  assert.equal(await liveLease.renew(30_000), true);
  await writeFile(liveLease.lockPath, JSON.stringify({
    leaseId: 'other-holder',
    pid: process.pid,
    expiresAt: Date.now() + 60_000,
  }), 'utf8');
  assert.equal(await liveLease.renew(30_000), false);
  assert.equal(JSON.parse(await readFile(liveLease.lockPath, 'utf8')).leaseId, 'other-holder');
  await liveLease.release();
  // release() did not unlink other-holder's lock
  assert.equal(JSON.parse(await readFile(liveLease.lockPath, 'utf8')).leaseId, 'other-holder');

  // sweepStaleLeases respects 1.5s initializing grace period on a freshly created empty .lease.json
  const initDir = path.join(dir, 'init-leases');
  await mkdir(initDir, { recursive: true });
  await writeFile(path.join(initDir, 'fresh__init.lease.json'), '', 'utf8');
  const sweptInit = await sweepStaleLeases(initDir, { fix: true });
  assert.equal(sweptInit.stale.length, 0);
  assert.equal(sweptInit.active.length, 1);
});

test('recipe-compiler P1 fixes: no /g lastIndex bug, #feedback not fragile, url_prefix safe truncation, aligned stepIndex, drag both-coords, pointer ops, sensitive query keys', () => {
  // 1. Repeated placeholder checks unaffected by /g lastIndex
  assert.equal(normalizeRouteTemplate('https://a.test/{{id}}/edit'), 'https://a.test/:param/edit');
  assert.equal(normalizeRouteTemplate('https://a.test/{{id}}/view'), 'https://a.test/:param/view');

  // 2. #feedback is NOT flagged as dynamic; .css-1a2b3c4d / #a1b2c3d4 / UUID ARE flagged
  const feedbackQ = assessRecipeQuality({
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://a.test/home' }, { op: 'click', selector: '#feedback' }],
    assertions: [{ type: 'min_steps', count: 2 }],
  });
  assert.equal(feedbackQ.score, 100);
  const hashQ = assessRecipeQuality({
    domain: 'browser',
    steps: [{ op: 'goto', url: 'https://a.test/home' }, { op: 'click', selector: '#a1b2c3d4' }],
    assertions: [{ type: 'min_steps', count: 2 }],
  });
  assert.ok(hashQ.score < 100);

  // 3. Browser compile: sensitive query keys stripped, url_prefix stops before :id, stepIndex/min_steps aligned to steps, pointer ops supported
  const bArt = compileRecipeArtifactFromTraceEvents([
    { event: 'task_started', replayUrl: 'https://erp.test/orders/123456?auth_token=a&session_id=b&client_secret=c&csrf_token=d&view=full' },
    { event: 'replayable_step', op: 'fill', selector: '#q1', value: '{{q1}}', ok: true },
    { event: 'replayable_step', op: 'fill', selector: '#q2', value: '{{q2}}', ok: true },
    { event: 'replayable_step', op: 'pointer_click', x: 120, y: 240, button: 'left', ok: true },
    { event: 'replayable_step', op: 'pointer_drag', fromX: 10, fromY: 20, toX: 200, toY: 220, steps: 5, ok: true },
    { event: 'replayable_step', op: 'pointer_wheel', x: 100, y: 100, deltaY: 300, ok: true },
    { event: 'page_navigated', url: 'https://erp.test/orders/123456/detail' },
    { event: 'batch_step', ok: true, stepSpec: { op: 'read', selector: '#summary' } },
  ], { domain: 'browser' });
  assert.equal(bArt.startUrl, 'https://erp.test/orders/123456?view=full');
  assert.equal(bArt.steps[1].value, '{{q1}}');
  assert.equal(bArt.steps[2].value, '{{q2}}');
  assert.ok(bArt.steps.some(s => s.op === 'pointer_click' && s.x === 120 && s.y === 240));
  assert.ok(bArt.steps.some(s => s.op === 'pointer_drag' && s.toX === 200));
  assert.ok(bArt.steps.some(s => s.op === 'pointer_wheel' && s.deltaY === 300));
  assert.ok(bArt.assertions.some(a => a.type === 'url_prefix' && a.value === 'https://erp.test/orders'));
  assert.ok(bArt.assertions.some(a => a.type === 'min_steps' && a.count === bArt.steps.length));
  const readIdx = bArt.steps.findIndex(s => s.op === 'read');
  assert.ok(bArt.assertions.some(a => a.type === 'step_text_non_empty' && a.stepIndex === readIdx));

  // 4. Desktop drag: must normalize BOTH start and end coords to mark coordinateSpace='normalized'
  const dPartial = compileRecipeArtifactFromTraceEvents([
    { event: 'batch_step', action: 'drag', x: 200, y: 200, endX: 9999, endY: 9999, windowBounds: { x: 100, y: 100, width: 400, height: 400 }, ok: true },
  ], { domain: 'desktop' });
  assert.equal(dPartial.steps[0].coordinateSpace, undefined);
  assert.equal(dPartial.steps[0].x, 200);
  assert.equal(dPartial.steps[0].endX, 9999);

  const dBoth = compileRecipeArtifactFromTraceEvents([
    { event: 'batch_step', action: 'drag', x: 200, y: 200, endX: 300, endY: 300, windowBounds: { x: 100, y: 100, width: 400, height: 400 }, ok: true },
  ], { domain: 'desktop' });
  assert.equal(dBoth.steps[0].coordinateSpace, 'normalized');
  assert.equal(dBoth.steps[0].x, 250);
  assert.equal(dBoth.steps[0].endX, 500);
});

test('hub & hub-stdio P0/P1: fast-path guards, query-aware goto remap, desktop_inspect windowId mapping, reconcile_confirm hardening, local.json gatewayUrl & child stdio hardening', async t => {
  const { createStdioMcpChild } = await import('./hub-stdio.mjs');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-p0p1-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const kernel = openStateKernel({ dbPath: path.join(dir, 'state', 'aap.db'), env });
  const calls = [];
  let batchResponse = null;
  let probeCalls = 0;
  let lastProbedUrl = '';
  let elicitDecision = 'reject';
  let hub;
  hub = createAapHub({
    kernel,
    env,
    probeGateway: async ({ gatewayUrl }) => {
      probeCalls += 1;
      lastProbedUrl = gatewayUrl;
      return { available: false, gatewayUrl };
    },
    sendToClient: msg => {
      if (msg.method === 'elicitation/create' && msg.id) {
        setImmediate(() => {
          void hub.handleJsonRpc({
            jsonrpc: '2.0',
            id: msg.id,
            result: elicitDecision === 'accept' ? { action: 'accept', content: { confirm: true } } : { action: 'decline' },
          });
        });
      }
    },
    callDownstream: async (kind, toolName, args) => {
      calls.push({ kind, toolName, args });
      if (toolName === 'browser_batch' && batchResponse) return batchResponse(args);
      if (toolName === 'desktop_batch' && args.operationId === 'desk-elicit-op' && !args.approvalId) {
        const ticket = kernel.issueApproval({ operationId: 'desk-elicit-op', actionSummary: 'Delete desktop file', requireHumanChannel: true });
        const sc = { status: 'approval_required', operationId: 'desk-elicit-op', approvalId: ticket.approvalId };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      if (toolName === 'browser_task' && args.operation?.id === 'status-url-op' && !args.approvalId) {
        const ticket = kernel.issueApproval({ operationId: 'status-url-op', actionSummary: 'Submit', requireHumanChannel: true });
        const sc = { status: 'approval_required', operationId: 'status-url-op', approvalId: ticket.approvalId };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      const sc = { ok: true, toolName, args };
      return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. HUB_TOOLS check: no specific model name hardcode, aap_trace has includeLocalhost, total JSON < 5000B
  const browserTool = hub.tools.find(x => x.name === 'browser_task');
  assert.doesNotMatch(browserTool.description, /\b(?:claude-|gpt-|gemini-)/i);
  const traceTool = hub.tools.find(x => x.name === 'aap_trace');
  assert.ok(traceTool.inputSchema.properties.includeLocalhost);
  assert.ok(Buffer.byteLength(JSON.stringify(hub.tools), 'utf8') < 5_000);

  // 2. desktop_inspect maps targetWindowId -> windowId
  await hub.callTool('desktop_inspect', { targetWindowId: 4242, includeA11y: true });
  assert.equal(calls.at(-1).args.windowId, 4242);
  assert.equal(calls.at(-1).args.targetWindowId, undefined);
  assert.equal(calls.at(-1).args.includeAccessibility, true);

  // 3. handleHubDiscoverTool reads gatewayUrl from browser_task/local.json and skips TCP probe on topic='recipes'
  const browserCfgDir = path.join(dir, 'mcp', 'browser_task');
  await mkdir(browserCfgDir, { recursive: true });
  await writeFile(path.join(browserCfgDir, 'local.json'), JSON.stringify({ gatewayUrl: 'http://127.0.0.1:29999/v1/messages' }), 'utf8');
  probeCalls = 0;
  await hub.callTool('aap_discover', { topic: 'recipes' });
  assert.equal(probeCalls, 0, 'topic=recipes must not run TCP gateway probe');
  const discAll = (await hub.callTool('aap_discover', {})).structuredContent;
  assert.equal(probeCalls, 1);
  assert.equal(lastProbedUrl, 'http://127.0.0.1:29999/v1/messages');
  assert.equal(discAll.capabilities.gatewayUrl, 'http://127.0.0.1:29999/v1/messages');

  // 4. Browser recipe fast-path guards
  kernel.saveRecipe({
    name: 'search-orders',
    domain: 'browser',
    description: 'Search customer orders',
    steps: [
      { op: 'goto', url: 'https://portal.test/orders?tab=active' },
      { op: 'fill', selector: '#q', value: '{{q}}' },
      { op: 'read', selector: '#res' },
    ],
    assertions: [
      { type: 'min_steps', count: 3 },
      { type: 'step_text_non_empty', stepIndex: 2 },
    ],
  });

  // 4a. Non-fallback non-penalty error (POLICY_DENIED) must NOT deduct health or fall back to L2
  calls.length = 0;
  batchResponse = () => ({
    isError: true,
    content: [{ type: 'text', text: JSON.stringify({ ok: false, error: { code: 'POLICY_DENIED', message: 'Denied' } }) }],
    structuredContent: { ok: false, error: { code: 'POLICY_DENIED', message: 'Denied' } },
  });
  const policyBlocked = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '123' } },
  });
  assert.equal(policyBlocked.isError, true);
  assert.equal(policyBlocked.structuredContent.error.code, 'POLICY_DENIED');
  assert.equal(calls.length, 1);
  assert.equal(kernel.getRecipe('search-orders').failureStreak, 0);

  // 4b. useRecipe: true must NOT blindly match unrelated goal or different route even when candidates.length === 1
  calls.length = 0;
  batchResponse = null;
  await hub.callTool('browser_task', {
    goal: 'Delete user profile',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { useRecipe: true, recipeParams: { q: '123' } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_task');

  // 4c. mode='readonly' skips fast path when recipe has mutating steps
  calls.length = 0;
  await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    mode: 'readonly',
    advanced: { recipe: 'search-orders', recipeParams: { q: '123' } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_task');

  // 4d. Unsupported advanced params (mockRoutes / manual recordVideo) skip fast path
  calls.length = 0;
  const mockFastRes = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '4d-mock' }, mockRoutes: [{ urlPattern: '**/api/*' }] },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_task');
  assert.match(mockFastRes.structuredContent.operationId, /^recipe_replay_[0-9a-f]{24}$/);

  calls.length = 0;
  const videoFastRes = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '4d-video' }, recordVideo: { mode: 'manual' } },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_task');
  assert.match(videoFastRes.structuredContent.operationId, /^recipe_replay_[0-9a-f]{24}$/);

  // 4e. Different query string does NOT strip leading goto; assertions aligned to 3 steps pass; same query DOES strip & remaps assertions -1
  calls.length = 0;
  batchResponse = batchArgs => {
    const payload = {
      ok: true,
      finalUrl: 'https://portal.test/orders?tab=active',
      completedSteps: batchArgs.steps.length,
      steps: batchArgs.steps.map(s => ({ op: s.op, ok: true, text: s.op === 'read' ? 'FOUND' : undefined })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  };
  const diffQueryRes = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=archived',
    advanced: { recipe: 'search-orders', recipeParams: { q: '4e-diff' } },
  });
  assert.equal(diffQueryRes.isError, undefined);
  assert.equal(calls[0].args.steps.length, 3, 'different query string must keep leading goto');
  assert.equal(calls[0].args.steps[0].op, 'goto');

  calls.length = 0;
  const sameQueryRes = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '4e-same' } },
  });
  assert.equal(sameQueryRes.isError, undefined);
  assert.equal(calls[0].args.steps.length, 2, 'identical origin+path+search strips leading goto and remaps assertions -1');

  // 4e2. humanize + auto recordVideo + lanePreset pass through recipe fast path to browser_batch
  calls.length = 0;
  const demoFastRes = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '124' }, humanize: true, recordVideo: true, lanePreset: 'staging-order', laneHeaders: { 'x-lane': 'fast' } },
  });
  assert.equal(demoFastRes.isError, undefined);
  assert.equal(calls.length, 1);
  assert.equal(calls[0].toolName, 'browser_batch');
  assert.equal(calls[0].args.humanize, true);
  assert.equal(calls[0].args.recordVideo, true);
  assert.equal(calls[0].args.lanePreset, 'staging-order');
  assert.deepEqual(calls[0].args.laneHeaders, { 'x-lane': 'fast' });

  // 4e3. browser_headers tool proxies cleanly to downstream browser MCP and flattens params
  calls.length = 0;
  await hub.callTool('browser_headers', {
    op: 'upsert',
    provider: 'work',
    name: 'staging-order',
    params: { headers: [{ name: 'x-canary-env', value: 'staging_v1', enabled: true }] },
  });
  assert.equal(calls.length, 1);
  assert.equal(calls[0].kind, 'browser');
  assert.equal(calls[0].toolName, 'browser_headers');
  assert.equal(calls[0].args.op, 'upsert');
  assert.equal(calls[0].args.provider, 'work');
  assert.equal(calls[0].args.name, 'staging-order');
  assert.equal(calls[0].args.headers[0].name, 'x-canary-env');

  for (const [op, params] of [['import', { input: 'x-tt-env: ppe_demo' }], ['export', { format: 'kv' }]]) {
    await hub.callTool('browser_headers', { op, provider: 'work', name: 'demo', params });
    assert.deepEqual(calls.at(-1).args, { op, provider: 'work', name: 'demo', ...params });
  }

  // 4f. Post-execution assertion failure on mutating recipe must NOT fall back to L2
  calls.length = 0;
  batchResponse = batchArgs => {
    const payload = {
      ok: true,
      finalUrl: 'https://portal.test/orders?tab=active',
      completedSteps: batchArgs.steps.length,
      steps: batchArgs.steps.map(s => ({ op: s.op, ok: true, text: '' })),
    };
    return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
  };
  const mutAssertFail = await hub.callTool('browser_task', {
    goal: 'Search customer orders',
    startUrl: 'https://portal.test/orders?tab=active',
    advanced: { recipe: 'search-orders', recipeParams: { q: '125' } },
  });
  assert.equal(mutAssertFail.isError, true);
  assert.equal(mutAssertFail.structuredContent.error.code, 'RECIPE_ASSERTION_FAILED');
  assert.equal(calls.length, 1, 'must NOT fall back to L2 after mutating batch failed post-assertion');

  // 5. desktop_batch human elicitation rejection must NOT deduct recipe health score
  await hub.handleJsonRpc({ jsonrpc: '2.0', id: 901, method: 'initialize', params: { capabilities: { elicitation: {} } } });
  kernel.saveRecipe({ name: 'desk-del', domain: 'desktop', steps: [{ action: 'click', x: 10, y: 10 }] });
  elicitDecision = 'reject';
  const deskDeclined = await hub.callTool('desktop_batch', { recipe: 'desk-del', operationId: 'desk-elicit-op' });
  assert.equal(deskDeclined.isError, true);
  assert.equal(deskDeclined.structuredContent.error.code, 'APPROVAL_REJECTED_BY_USER');
  assert.equal(kernel.getRecipe('desk-del').failureStreak, 0);

  // 6. browser_task elicitation retry preserves advanced.operation.statusUrl
  elicitDecision = 'accept';
  calls.length = 0;
  const retryStatus = await hub.callTool('browser_task', {
    goal: 'Submit form',
    startUrl: 'https://portal.test/submit',
    operationId: 'status-url-op',
    advanced: { operation: { statusUrl: 'https://portal.test/api/status/1' } },
  });
  assert.equal(retryStatus.isError, undefined);
  assert.equal(calls.at(-1).args.operation?.statusUrl, 'https://portal.test/api/status/1');
  assert.ok(calls.at(-1).args.approvalId);

  // 7. aap_resume(reconcile_confirm) enum check, OPERATION_NOT_FOUND, and strict mode block
  const badEnum = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-x', confirmedEffect: 'bogus' });
  assert.equal(badEnum.structuredContent.error.code, 'INVALID_ARGS');
  const notFound = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-missing', confirmedEffect: 'applied' });
  assert.equal(notFound.structuredContent.error.code, 'OPERATION_NOT_FOUND');
  kernel.reserveOperation({ operationId: 'op-strict-rec', domain: 'browser', target: 'https://a.test' });
  kernel.setApprovalPolicyMode('strict');
  const strictBlock = await hub.callTool('aap_resume', { op: 'reconcile_confirm', operationId: 'op-strict-rec', confirmedEffect: 'applied' });
  assert.equal(strictBlock.structuredContent.error.code, 'HUMAN_CHANNEL_REQUIRED');

  // 8. createStdioMcpChild: heavy stderr drain (8KB ring), init timeout kills & evicts, graceful stdin.end close, internal progressToken does not leak upstream
  const noisyChild = path.join(dir, 'noisy-child.mjs');
  const cleanupMarker = path.join(dir, 'cleanup-marker.txt');
  await writeFile(noisyChild, `
    import fs from 'node:fs';
    import readline from 'node:readline';
    // Emit >24KB to stderr to verify continuous draining with no pipe deadlock
    for (let i = 0; i < 40; i++) process.stderr.write('E'.repeat(1024) + '\\n');
    const rl = readline.createInterface({ input: process.stdin });
    rl.on('line', line => {
      const msg = JSON.parse(line);
      if (msg.method === 'initialize') {
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { protocolVersion: '2024-11-05', capabilities: { tools: {} }, serverInfo: { name: 'noisy', version: '1.0' } } }) + '\\n');
      } else if (msg.method === 'tools/call') {
        const tok = msg.params?._meta?.progressToken;
        if (tok !== undefined) {
          process.stdout.write(JSON.stringify({ jsonrpc: '2.0', method: 'notifications/progress', params: { progressToken: tok, progress: 1 } }) + '\\n');
        }
        process.stdout.write(JSON.stringify({ jsonrpc: '2.0', id: msg.id, result: { content: [{ type: 'text', text: JSON.stringify({ ok: true, sawToken: Boolean(tok) }) }] } }) + '\\n');
      }
    });
    process.stdin.once('end', () => {
      fs.writeFileSync(${JSON.stringify(cleanupMarker)}, 'graceful-ok', 'utf8');
      process.exit(0);
    });
  `, 'utf8');

  const childHandle = createStdioMcpChild(noisyChild);
  const resCall = await childHandle.callTool('ping', {});
  assert.equal(JSON.parse(resCall.content[0].text).ok, true);
  assert.ok(childHandle.getStderrTail().length > 0 && childHandle.getStderrTail().length <= 8 * 1024);
  await childHandle.close();
  assert.equal(await readFile(cleanupMarker, 'utf8'), 'graceful-ok');

  // Internal downstreamToken on browser_task without upstream progressToken does NOT leak progress notification to client
  const emittedNotes = [];
  const internalTokHub = createAapHub({
    kernel: openStateKernel({ dbPath: ':memory:' }),
    env,
    downstreamEntries: { browser: noisyChild },
    sendToClient: note => emittedNotes.push(note),
    probeGateway: async () => ({ available: false }),
  });
  t.after(() => internalTokHub.close());
  const longRes = await internalTokHub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 500,
    method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: 'test', startUrl: 'https://example.com' } },
  });
  assert.equal(JSON.parse(longRes.result.content[0].text).sawToken, true);
  assert.equal(emittedNotes.filter(n => n.method === 'notifications/progress').length, 0);

  // Initialize timeout kills hung child and triggers onExit
  const hungChild = path.join(dir, 'hung-child.mjs');
  await writeFile(hungChild, 'setInterval(() => {}, 1000);\n', 'utf8');
  let exitCalled = false;
  const hungHandle = createStdioMcpChild(hungChild, { initTimeoutMs: 200, onExit: () => { exitCalled = true; } });
  await assert.rejects(() => hungHandle.callTool('ping', {}), /Downstream MCP timeout for initialize/);
  assert.equal(exitCalled, true);
});

test('Corner-case audit Wave 1: dry_run_guard enforcement, desktop compile_from_trace, saveRecipe health reset, fast-path isolation, lease TOCTOU, SSE thinking', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-wave1-audit-'));
  t.after(() => rm(dir, { recursive: true, force: true }));
  const kernel = openStateKernel({ dbPath: ':memory:' });
  t.after(() => kernel.close());

  // 1. evaluatePolicyGate MUST verify & consume dry_run_guard approvals even when goal does not match static policy regexes
  const goal = 'Update shipping address on order #42';
  const target = 'https://shop.example.com/orders/42';
  const hash = computeActionFingerprint({ domain: 'browser', target, goal });
  const dryTicket = kernel.issueApproval({
    operationId: 'op-dry-nonregex-1',
    kind: 'dry_run_guard',
    actionSummary: 'Dry-run intercepted POST /api/orders/42',
    actionHash: hash,
    riskLevel: 'high',
  });
  // Missing approvalId while pending dry-run ticket exists -> blocked
  const blockedNoId = evaluatePolicyGate({ domain: 'browser', text: goal, goal, target, operationId: 'op-dry-nonregex-1', kernel });
  assert.equal(blockedNoId.allowed, false);
  assert.equal(blockedNoId.approvalRequired, true);
  // Passing unapproved approvalId -> blocked
  const blockedPending = evaluatePolicyGate({ domain: 'browser', text: goal, goal, target, operationId: 'op-dry-nonregex-1', approvalId: dryTicket.approvalId, kernel });
  assert.equal(blockedPending.allowed, false);
  assert.match(blockedPending.code, /APPROVAL_NOT_APPROVED/);
  // Approve ticket, then tamper goal -> TARGET_SNAPSHOT_DRIFTED
  assert.equal(kernel.decideApproval(dryTicket.approvalId, 'approve_once', { actor: 'human_cli' }).ok, true);
  const tampered = evaluatePolicyGate({ domain: 'browser', text: 'Delete everything', goal: 'Delete everything', target, operationId: 'op-dry-nonregex-1', approvalId: dryTicket.approvalId, kernel });
  assert.equal(tampered.allowed, false);
  assert.equal(tampered.code, 'TARGET_SNAPSHOT_DRIFTED');
  // Exact match succeeds and consumes the ticket once
  const approved = evaluatePolicyGate({ domain: 'browser', text: goal, goal, target, operationId: 'op-dry-nonregex-1', approvalId: dryTicket.approvalId, kernel });
  assert.equal(approved.allowed, true);
  assert.equal(kernel.getApproval(dryTicket.approvalId).status, 'consumed');
  // Replay of consumed ticket fails
  const replayed = evaluatePolicyGate({ domain: 'browser', text: goal, goal, target, operationId: 'op-dry-nonregex-1', approvalId: dryTicket.approvalId, kernel });
  assert.equal(replayed.allowed, false);

  // Rejected dry-run ticket blocks subsequent execution without approvalId
  const rejTicket = kernel.issueApproval({ operationId: 'op-dry-rej-1', kind: 'dry_run_guard', actionSummary: 'Dry-run', actionHash: hash });
  assert.equal(kernel.decideApproval(rejTicket.approvalId, 'reject', { actor: 'human_cli' }).ok, true);
  const blockedRej = evaluatePolicyGate({ domain: 'browser', text: goal, goal, target, operationId: 'op-dry-rej-1', kernel });
  assert.equal(blockedRej.allowed, false);
  assert.equal(blockedRej.code, 'APPROVAL_REJECTED_BY_USER');

  // 2. Desktop compile_from_trace preserves coords for OCR/UIA fallback clicks, converts key_press->hotkey, filters unsupported actions, clamps durationMs, parameterizes clipboard_write
  const compiledDesktop = compileRecipeArtifactFromTraceEvents([
    { event: 'action', ok: true, action: 'click', elementId: 't3', x: 150, y: 200, windowBounds: { x: 100, y: 100, width: 500, height: 400 }, appName: 'Notepad' },
    { event: 'action', ok: true, action: 'key_press', key: 'Return', appName: 'Notepad' },
    { event: 'action', ok: true, action: 'wait', durationMs: 25, appName: 'Notepad' },
    { event: 'action', ok: true, action: 'clipboard_write', text: 'secret', appName: 'Notepad' },
    { event: 'action', ok: true, action: 'drag_path', points: [{ x: 1, y: 1 }, { x: 2, y: 2 }], appName: 'Notepad' },
    { event: 'action', ok: true, action: 'ax_press', elementId: 'e5', appName: 'Notepad' },
  ], { domain: 'desktop' });
  assert.equal(compiledDesktop.steps.length, 5);
  assert.equal(compiledDesktop.steps[0].action, 'click');
  assert.equal(compiledDesktop.steps[0].elementId, undefined, 'click must strip OCR/UIA elementId so desktop_batch uses coords');
  assert.equal(compiledDesktop.steps[0].coordinateSpace, 'normalized');
  assert.equal(compiledDesktop.steps[0].x, 100);
  assert.equal(compiledDesktop.steps[0].y, 250);
  assert.deepEqual(compiledDesktop.steps[1], { action: 'hotkey', keys: ['Return'], appName: 'Notepad' });
  assert.equal(compiledDesktop.steps[2].durationMs, 50);
  assert.equal(compiledDesktop.steps[3].text, '{{clipboard_text}}');
  assert.equal(compiledDesktop.steps[4].elementId, 'e5');
  assert.ok(compiledDesktop.warnings.some(w => w.includes('drag_path')));

  // 3. saveRecipe ON CONFLICT resets recent_outcomes_json so repaired recipe recovers healthScore to 100
  kernel.saveRecipe({ name: 'heal-me', domain: 'browser', steps: [{ op: 'read', selector: '#a' }] });
  kernel.recordRecipeOutcome('heal-me', false);
  kernel.recordRecipeOutcome('heal-me', false);
  assert.ok(kernel.getRecipe('heal-me').healthScore < 60);
  kernel.saveRecipe({ name: 'heal-me', domain: 'browser', steps: [{ op: 'read', selector: '#b' }], assertions: [{ type: 'all_steps_ok' }] });
  const healed = kernel.getRecipe('heal-me');
  assert.deepEqual(healed.recentOutcomes, []);
  assert.equal(healed.recentSuccessRate, 100);
  assert.equal(healed.healthScore, 100);

  // 4. Parameterized goto URL normalizes to :id matching concrete /orders/12345 AND isolated session skips browser recipe fast-path
  const sk1 = computeRecipeSkeleton('browser', [{ op: 'goto', url: 'https://shop.example.com/orders/{{orderId}}' }, { op: 'read', selector: '#status' }]);
  const sk2 = computeRecipeSkeleton('browser', [{ op: 'goto', url: 'https://shop.example.com/orders/12345' }, { op: 'read', selector: '#status' }]);
  assert.equal(sk1.skeletonHash, sk2.skeletonHash);

  const called = [];
  kernel.saveRecipe({
    name: 'order-status-iso',
    domain: 'browser',
    description: '查询订单状态',
    steps: [{ op: 'goto', url: 'https://shop.example.com/orders/{{orderId}}' }, { op: 'read', selector: '#st' }],
  });
  const hubIso = createAapHub({
    kernel,
    env: { ...process.env, AAP_DATA_DIR: dir },
    callDownstream: async (kind, tool, args) => {
      called.push({ kind, tool, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true }) }], structuredContent: { ok: true } };
    },
    probeGateway: async () => ({ available: true }),
  });
  t.after(() => hubIso.close());
  await hubIso.callTool('browser_task', {
    goal: '查询订单状态',
    startUrl: 'https://shop.example.com/orders/12345',
    advanced: { useRecipe: true, recipeParams: { orderId: '12345' }, session: 'isolated' },
  });
  assert.equal(called.at(-1).tool, 'browser_task', 'session=isolated must bypass real-browser recipe fast-path');

  // 5. reclaimStaleLock refuses to delete a live lock even when expectedLeaseId matches (renewed same-leaseId TOCTOU)
  const liveLease = await acquireCrossProcessLease({ dir, scope: 'audit', key: 'live-reclaim', ttlMs: 30_000 });
  try {
    const reclaimed = await reclaimStaleLock(liveLease.lockPath, liveLease.leaseId);
    assert.equal(reclaimed, false, 'must NOT delete live lock even if expectedLeaseId matches');
    const stillThere = JSON.parse(await readFile(liveLease.lockPath, 'utf8'));
    assert.equal(stillThere.leaseId, liveLease.leaseId);
  } finally {
    await liveLease.release();
  }
  // Empty freshly-created lock file within INIT_GRACE_MS must also be preserved
  const freshEmptyLock = path.join(dir, 'fresh-empty.lease.json');
  await writeFile(freshEmptyLock, '', 'utf8');
  assert.equal(await reclaimStaleLock(freshEmptyLock, null), false);
  assert.equal(await readFile(freshEmptyLock, 'utf8'), '');

  // 6. SSE accumulator retains thinking_delta + signature_delta and marks transient stream errors retryable
  const acc = createAnthropicSseAccumulator();
  acc.processLine('data: {"type":"content_block_start","index":0,"content_block":{"type":"thinking","thinking":""}}');
  acc.processLine('data: {"type":"content_block_delta","index":0,"delta":{"type":"thinking_delta","thinking":"step 1"}}');
  acc.processLine('data: {"type":"content_block_delta","index":0,"delta":{"type":"signature_delta","signature":"sig_abc"}}');
  acc.processLine('data: {"type":"message_stop"}');
  const finalMsg = acc.finalize();
  assert.equal(finalMsg.content[0].thinking, 'step 1');
  assert.equal(finalMsg.content[0].signature, 'sig_abc');
  const errAcc = createAnthropicSseAccumulator();
  assert.throws(
    () => errAcc.processLine('data: {"type":"error","error":{"type":"overloaded_error","message":"Overloaded"}}'),
    err => err.retryable === true && err.code === 'overloaded_error',
  );
});

test('Bounded delegated execution: grantScope validation, noise-invariant digest, VM Authorized Write-Gate, and Elicitation scope summary', async t => {
  const { createHash } = await import('node:crypto');
  const { normalizeGrantScope, buildGrantScopeSummary } = await import('./state-kernel.mjs');
  const {
    sha256HexPure,
    extractBusinessPayloadProfile,
    buildGrantScopeFromSideEffects,
    buildAuthorizedWriteGateRoutes,
    extractScopeViolations,
  } = await import('../browser_task/web-dry-run.mjs');
  const { createMockRouteEvaluator } = await import('../browser_task/mock-routes.mjs');
  const { runCheckedBrowserTask } = await import('../browser_task/browser-task-execution.mjs');

  const dir = await mkdtemp(path.join(tmpdir(), 'aap-point-grant-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  let kernelToClose = null;
  let hubToClose = null;
  t.after(async () => {
    await hubToClose?.close?.().catch(() => {});
    kernelToClose?.close?.();
    await rm(dir, { recursive: true, force: true });
  });

  // 1. 纯 JS SHA-256 与 node:crypto 逐比特一致
  for (const sample of ['', 'hello', '确认支付 ¥199', '{"a":1,"b":[true,"中文"]}']) {
    assert.equal(sha256HexPure(sample), createHash('sha256').update(sample, 'utf8').digest('hex'));
  }

  // 2. 去动态噪声键业务摘要：动态 timestamp/nonce/requestId/_t 变化不影响摘要，但金额/目标变更立即失配
  const p1 = extractBusinessPayloadProfile(
    JSON.stringify({ orderId: 'ORD-101', amount: 199, meta: { note: 'ok', _t: 111 }, timestamp: 1700001, nonce: 'abc' }),
    'application/json',
  );
  const p2 = extractBusinessPayloadProfile(
    JSON.stringify({ amount: 199, orderId: 'ORD-101', meta: { note: 'ok', requestId: 'r-2' }, csrfToken: 'tok-9', timestamp: 1700999 }),
    'application/json',
  );
  const pTampered = extractBusinessPayloadProfile(
    JSON.stringify({ orderId: 'ORD-101', amount: 9999, meta: { note: 'ok' }, timestamp: 1700999 }),
    'application/json',
  );
  assert.deepEqual(p1.bodyKeys, ['amount', 'meta', 'orderId']);
  assert.equal(p1.businessValueDigest, p2.businessValueDigest);
  assert.notEqual(p1.businessValueDigest, pTampered.businessValueDigest);

  // multipart 忽略随机 boundary，只锚定字段名和文件名
  const mp1 = extractBusinessPayloadProfile('------BoundaryA\r\nContent-Disposition: form-data; name="file"; filename="doc.pdf"\r\n\r\nPDF\r\n------BoundaryA--', 'multipart/form-data; boundary=----BoundaryA');
  const mp2 = extractBusinessPayloadProfile('------BoundaryZ\r\nContent-Disposition: form-data; name="file"; filename="doc.pdf"\r\n\r\nPDF\r\n------BoundaryZ--', 'multipart/form-data; boundary=----BoundaryZ');
  assert.equal(mp1.businessValueDigest, mp2.businessValueDigest);

  // 3. normalizeGrantScope 拒绝宽泛通配符与越界配额
  assert.throws(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: '*', pathname: '/api/pay' }] }), { code: 'INVALID_GRANT_SCOPE' });
  assert.throws(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: 'https://shop.test', pathname: '/api/*' }] }), { code: 'INVALID_GRANT_SCOPE' });
  assert.throws(() => normalizeGrantScope({ allowedWrites: [{ method: 'POST', origin: 'https://shop.test', pathname: '/api/pay', maxCount: 99 }] }), { code: 'INVALID_GRANT_SCOPE' });
  assert.throws(() => normalizeGrantScope({ allowedActions: [{ op: 'click', origin: 'https://shop.test' }] }), { code: 'INVALID_GRANT_SCOPE' });
  assert.throws(() => normalizeGrantScope({ allowExtraOrigins: ['https://*.evil.test'] }), { code: 'INVALID_GRANT_SCOPE' });

  // 4. Dry-Run 截获 -> 构建精确 grantScope -> 真实 VM 沙箱点位白名单写锁端到端验证
  const summary = extractSideEffectSummary({
    capturedRequests: [{
      method: 'POST',
      url: 'https://shop.test/api/orders/101/pay',
      status: 428,
      headers: { 'content-type': 'application/json' },
      responseHeaders: { 'x-aap-dry-run': '1' },
      postData: JSON.stringify({ orderId: 'ORD-101', amount: 199, timestamp: 1700001 }),
    }],
  });
  const grantScope = buildGrantScopeFromSideEffects(summary);
  assert.equal(grantScope.allowedWrites.length, 1);
  assert.equal(grantScope.allowedWrites[0].maxCount, 1);
  assert.match(buildGrantScopeSummary(grantScope), /POST https:\/\/shop\.test\/api\/orders\/101\/pay/);

  const gateRoutes = buildAuthorizedWriteGateRoutes({ grantScope });
  const evaluator = createMockRouteEvaluator(gateRoutes);

  // 只读 GraphQL Query 不消耗写配额直接放行
  const gqlQuery = evaluator.evaluate({
    request: {
      url: 'https://shop.test/graphql',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ query: 'query GetOrder { order { id } }', operationName: 'GetOrder' }),
    },
  });
  assert.equal(gqlQuery.action, 'continue');

  // 篡改金额 -> payload_mismatch 403 物理阻断（且不消耗配额）
  const badAmount = evaluator.evaluate({
    request: {
      url: 'https://shop.test/api/orders/101/pay',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ orderId: 'ORD-101', amount: 9999, timestamp: 1700002 }),
    },
  });
  assert.equal(badAmount.action, 'fulfill');
  assert.equal(badAmount.status, 403);
  assert.equal(badAmount.headers['x-aap-scope-reason'], 'payload_mismatch');

  // 越界 DELETE -> unauthorized_mutation 403 物理阻断
  const unauthDelete = evaluator.evaluate({
    request: { url: 'https://shop.test/api/account', method: 'DELETE', headers: {} },
  });
  assert.equal(unauthDelete.status, 403);
  assert.equal(unauthDelete.headers['x-aap-scope-reason'], 'unauthorized_mutation');

  // 精确匹配授权点位（更换动态 timestamp/nonce）-> 第 1 次真实放行
  const firstValid = evaluator.evaluate({
    request: {
      url: 'https://shop.test/api/orders/101/pay',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ amount: 199, orderId: 'ORD-101', nonce: 'fresh-nonce', timestamp: 1799999 }),
    },
  });
  assert.equal(firstValid.action, 'continue');

  // 第 2 次重放同一笔支付 -> quota_exceeded 403 物理阻断
  const secondReplay = evaluator.evaluate({
    request: {
      url: 'https://shop.test/api/orders/101/pay',
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      postData: JSON.stringify({ amount: 199, orderId: 'ORD-101', timestamp: 1800000 }),
    },
  });
  assert.equal(secondReplay.status, 403);
  assert.equal(secondReplay.headers['x-aap-scope-reason'], 'quota_exceeded');

  // extractScopeViolations 准确解析越权拦截日志
  const violations = extractScopeViolations({
    capturedRequests: [
      { method: 'POST', url: 'https://shop.test/api/orders/101/pay', responseHeaders: badAmount.headers, postData: '{"amount":9999}' },
      { method: 'DELETE', url: 'https://shop.test/api/account', responseHeaders: unauthDelete.headers },
    ],
  });
  assert.equal(violations.length, 2);
  assert.equal(violations[0].reason, 'payload_mismatch');
  assert.equal(violations[1].reason, 'unauthorized_mutation');

  // 5. SQLite 持久化 grantScope + runCheckedBrowserTask 核销后透传 authContext.grantScope
  const kernel = openStateKernel({ env });
  kernelToClose = kernel;
  assert.equal(kernel.inspectHealth().tableCount, 5, 'must preserve <= 5 tables harness invariant');
  const actionHash = computeActionFingerprint({ domain: 'browser', target: 'https://shop.test/checkout', goal: '提交订单' });
  const ticket = kernel.issueApproval({
    operationId: 'op-grant-e2e',
    kind: 'dry_run_guard',
    actionSummary: 'Pay ORD-101',
    actionHash,
    grantScope,
  });
  assert.equal(ticket.grantScope.allowedWrites[0].pathname, '/api/orders/101/pay');
  assert.equal(kernel.decideApproval(ticket.approvalId, 'approve_once', { actor: 'human_cli' }).ok, true);

  let receivedAuthCtx = null;
  const taskRes = await runCheckedBrowserTask(
    dir,
    async (_trace, guard, authContext) => {
      receivedAuthCtx = authContext;
      await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => ({
        content: [{ type: 'text', text: 'Executed 1/1 action(s).' }],
      }));
      return { content: [{ type: 'text', text: '{"answer":"done"}' }], structuredContent: { answer: 'done' } };
    },
    { goal: '提交订单', startUrl: 'https://shop.test/checkout', operation: { id: 'op-grant-e2e' }, approvalId: ticket.approvalId },
    new AbortController().signal,
    {},
    { env, enforcePolicy: true },
  );
  assert.equal(taskRes.isError, undefined);
  assert.equal(receivedAuthCtx?.grantScope?.allowedWrites?.[0]?.pathname, '/api/orders/101/pay');

  // 6. Hub Elicitation 弹窗文案清晰展示精确授权点位范围
  const elicitedMessages = [];
  const hub = createAapHub({
    kernel,
    env,
    sendToClient: msg => {
      if (msg.method === 'elicitation/create') {
        elicitedMessages.push(msg.params.message);
        void hub.handleJsonRpc({ jsonrpc: '2.0', id: msg.id, result: { action: 'accept', content: { confirm: true } } });
      }
    },
    callDownstream: async (_kind, _tool, args) => {
      if (!args.approvalId) {
        const t2 = kernel.issueApproval({
          operationId: 'op-elicit-grant',
          kind: 'dry_run_guard',
          actionSummary: 'Dry-run pay',
          grantScope,
          requireHumanChannel: true,
        });
        const sc = {
          status: 'approval_required',
          dryRun: true,
          operationId: 'op-elicit-grant',
          approvalId: t2.approvalId,
          grantScope: t2.grantScope,
          grantScopeSummary: t2.grantScopeSummary,
          interceptedRequests: summary.httpWrites,
        };
        return { content: [{ type: 'text', text: JSON.stringify(sc) }], structuredContent: sc };
      }
      return { content: [{ type: 'text', text: '{"ok":true}' }], structuredContent: { ok: true, approvalId: args.approvalId } };
    },
    probeGateway: async () => ({ available: true }),
  });
  hubToClose = hub;
  await hub.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: { capabilities: { elicitation: {} } } });
  const elicitCall = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 2,
    method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: '提交订单', startUrl: 'https://shop.test/checkout', dryRun: true } },
  })).result;
  assert.equal(elicitCall.isError, undefined);
  assert.match(elicitedMessages[0], /精确点位/);
  assert.match(elicitedMessages[0], /POST https:\/\/shop\.test\/api\/orders\/101\/pay/);
});

test('Hub browser_task forwards resident tab sessionId/keepSession/sessionTtlMs (top-level & advanced), supports optional startUrl on reuse, and gates session_lease notifications', async () => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-hub-session-'));
  let kernel = null;
  let hub = null;
  try {
    const env = { ...process.env, AAP_DATA_DIR: dir, AAP_MCP_SUPERVISED: '1' };
    kernel = openStateKernel({ env });
    const calls = [];
    hub = createAapHub({
      kernel,
      env,
      callDownstream: async (kind, tool, args) => {
        calls.push({ kind, tool, args });
        const payload = {
          ok: true,
          answer: 'ok',
          sessionId: args.sessionId || 'tab_hub123456789',
          sessionTtlMs: args.sessionTtlMs ?? 180_000,
          tabCleanup: args.keepSession === false
            ? { status: 'closed' }
            : { status: 'kept_alive', sessionId: args.sessionId || 'tab_hub123456789', idleTtlMs: args.sessionTtlMs ?? 180_000, expiresAt: Date.now() + (args.sessionTtlMs ?? 180_000) },
        };
        return { content: [{ type: 'text', text: JSON.stringify(payload) }], structuredContent: payload };
      },
      probeGateway: async () => ({ available: true }),
    });

    // Schema 检查：startUrl 可选，顶层包含 sessionId/keepSession/sessionTtlMs
    const toolsList = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'tools/list', params: {} })).result.tools;
    const bt = toolsList.find(t => t.name === 'browser_task');
    assert.deepEqual(bt.inputSchema.required, ['goal']);
    assert.ok(bt.inputSchema.properties.sessionId);
    assert.ok(bt.inputSchema.properties.keepSession);
    assert.ok(bt.inputSchema.properties.sessionTtlMs);

    // 1. 顶层传 keepSession + 自定义 sessionTtlMs (600s)
    const r1 = (await hub.handleJsonRpc({
      jsonrpc: '2.0',
      id: 2,
      method: 'tools/call',
      params: {
        name: 'browser_task',
        arguments: {
          goal: '上传视频并保留页面',
          startUrl: 'https://studio.example/upload',
          keepSession: true,
          sessionTtlMs: 600_000,
        },
      },
    })).result;
    assert.equal(r1.isError, undefined);
    assert.equal(calls[0].args.keepSession, true);
    assert.equal(calls[0].args.sessionTtlMs, 600_000);
    assert.equal(calls[0].args.startUrl, 'https://studio.example/upload');

    // 2. 复用 sessionId 且省略 startUrl（不注入 undefined startUrl）
    const r2 = (await hub.handleJsonRpc({
      jsonrpc: '2.0',
      id: 3,
      method: 'tools/call',
      params: {
        name: 'browser_task',
        arguments: {
          goal: '检查上传进度',
          sessionId: 'tab_hub123456789',
        },
      },
    })).result;
    assert.equal(r2.isError, undefined);
    assert.equal(calls[1].args.sessionId, 'tab_hub123456789');
    assert.equal('startUrl' in calls[1].args, false);

    // 3. 通过 advanced 传入也能透传（顶层优先）
    await hub.handleJsonRpc({
      jsonrpc: '2.0',
      id: 4,
      method: 'tools/call',
      params: {
        name: 'browser_task',
        arguments: {
          goal: '最后一步并关闭',
          advanced: { sessionId: 'tab_hub123456789', keepSession: false, sessionTtlMs: 900_000 },
        },
      },
    });
    assert.equal(calls[2].args.sessionId, 'tab_hub123456789');
    assert.equal(calls[2].args.keepSession, false);
    assert.equal(calls[2].args.sessionTtlMs, 900_000);

    // 4. aap_discover(topic='browser.session') 返回常驻会话使用手册
    const disc = (await hub.handleJsonRpc({
      jsonrpc: '2.0',
      id: 5,
      method: 'tools/call',
      params: { name: 'aap_discover', arguments: { topic: 'browser.session' } },
    })).result;
    assert.equal(disc.isError, undefined);
    assert.match(disc.structuredContent.summary, /180/);
    assert.match(disc.structuredContent.summary, /sessionTtlMs/);
  } finally {
    await hub?.close().catch(() => {});
    kernel?.close?.();
    await rm(dir, { recursive: true, force: true });
  }
});

test('state-kernel historical schema snapshot upgrade and backup/restore round-trip preserve zero data loss', async t => {
  const { copyFile } = await import('node:fs/promises');
  const { DatabaseSync } = await import('node:sqlite');
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-kernel-snapshot-'));
  const dbPath = path.join(dir, 'aap.db');
  const backupPath = path.join(dir, 'aap.backup.db');
  t.after(() => rm(dir, { recursive: true, force: true }));

  // 1. 构造历史旧版 aap.db 快照（不含 recipes JIT 扩展列与 approvals.grant_scope_json）并灌入历史业务行
  const legacyDb = new DatabaseSync(dbPath);
  legacyDb.exec(`
    CREATE TABLE operations (
      operation_id TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      target TEXT NOT NULL DEFAULT '',
      binding_hash TEXT NOT NULL DEFAULT '',
      state TEXT NOT NULL,
      effect TEXT NOT NULL DEFAULT 'not_dispatched',
      trace_id TEXT NOT NULL DEFAULT '',
      late_replies_json TEXT NOT NULL DEFAULT '[]',
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE approvals (
      approval_id TEXT PRIMARY KEY,
      operation_id TEXT NOT NULL,
      kind TEXT NOT NULL,
      action_summary TEXT NOT NULL,
      snapshot_hash TEXT NOT NULL DEFAULT '',
      screenshot_path TEXT NOT NULL DEFAULT '',
      status TEXT NOT NULL,
      decision TEXT NOT NULL DEFAULT '',
      expires_at INTEGER NOT NULL,
      created_at INTEGER NOT NULL,
      decided_at INTEGER
    );
    CREATE TABLE recipes (
      name TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      description TEXT NOT NULL DEFAULT '',
      params_schema_json TEXT NOT NULL DEFAULT '{}',
      steps_json TEXT NOT NULL,
      assertions_json TEXT NOT NULL DEFAULT '[]',
      version INTEGER NOT NULL DEFAULT 1,
      success_count INTEGER NOT NULL DEFAULT 0,
      failure_streak INTEGER NOT NULL DEFAULT 0,
      disabled INTEGER NOT NULL DEFAULT 0,
      created_at INTEGER NOT NULL,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE policy_rules (
      rule_id TEXT PRIMARY KEY,
      domain TEXT NOT NULL,
      match_pattern TEXT NOT NULL,
      action TEXT NOT NULL,
      risk_level TEXT NOT NULL DEFAULT 'high',
      description TEXT NOT NULL DEFAULT '',
      enabled INTEGER NOT NULL DEFAULT 1,
      updated_at INTEGER NOT NULL
    );
    CREATE TABLE kv_meta (
      key TEXT PRIMARY KEY,
      value_json TEXT NOT NULL,
      updated_at INTEGER NOT NULL
    );
  `);
  const legacyTs = 1730000000000;
  legacyDb.prepare(
    'INSERT INTO operations VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('op-legacy-01', 'browser', 'https://legacy.example.test/pay', 'bind_legacy', 'applied', 'applied', 'tr_01', '[{"status":200}]', legacyTs, legacyTs);
  legacyDb.prepare(
    'INSERT INTO approvals VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('apr-legacy-01', 'op-legacy-01', 'sensitive_action', 'Legacy payment approval', 'snap_legacy', '', 'consumed', 'approve_once', legacyTs + 600_000, legacyTs, legacyTs + 1000);
  legacyDb.prepare(
    'INSERT INTO recipes VALUES (?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?, ?)',
  ).run('legacy-checkout', 'browser', 'Historical checkout recipe', '{}', JSON.stringify([{ op: 'click', selector: '#confirm' }]), '[]', 2, 7, 0, 0, legacyTs, legacyTs);
  legacyDb.close();

  // 2. 使用当前 StateKernel 打开历史快照，验证无损升级与历史业务数据 100% 完整可读
  const upgraded = openStateKernel({ dbPath });
  const health = upgraded.inspectHealth();
  assert.equal(health.ok, true);
  assert.equal(health.tableCount, 5);
  assert.equal(health.recoveredFromCorruption, false);

  const opBefore = upgraded.getOperation('op-legacy-01');
  assert.equal(opBefore?.effect, 'applied');
  assert.equal(opBefore?.bindingHash, 'bind_legacy');
  const aprBefore = upgraded.getApproval('apr-legacy-01');
  assert.equal(aprBefore?.status, 'consumed');
  assert.equal(aprBefore?.actionSummary, 'Legacy payment approval');
  const recBefore = upgraded.getRecipe('legacy-checkout');
  assert.equal(recBefore?.version, 2);
  assert.equal(recBefore?.successCount, 7);
  assert.deepEqual(recBefore?.steps, [{ op: 'click', selector: '#confirm' }]);
  assert.equal(recBefore?.archived, false);

  // 验证升级后的表结构已补齐新列（无损 ADD COLUMN）
  upgraded.close();
  const verifyColsDb = new DatabaseSync(dbPath);
  const recipeCols = new Set(verifyColsDb.prepare('PRAGMA table_info(recipes)').all().map(c => c.name));
  const approvalCols = new Set(verifyColsDb.prepare('PRAGMA table_info(approvals)').all().map(c => c.name));
  assert.ok(recipeCols.has('origin') && recipeCols.has('skeleton_hash') && recipeCols.has('archived'));
  assert.ok(approvalCols.has('grant_scope_json'));
  verifyColsDb.exec('PRAGMA wal_checkpoint(TRUNCATE);');
  verifyColsDb.close();

  // 3. 双恢复演练 A：备份 -> 变更后从备份精确回滚 -> 验证历史数据零丢失
  await copyFile(dbPath, backupPath);
  const mutated = openStateKernel({ dbPath });
  mutated.saveRecipe({ name: 'temp-rollout-recipe', domain: 'desktop', steps: [{ action: 'click', x: 10, y: 20 }] });
  assert.ok(mutated.getRecipe('temp-rollout-recipe'));
  mutated.close();

  // 清理 WAL/SHM 后还原备份
  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
  await copyFile(backupPath, dbPath);

  const restoredA = openStateKernel({ dbPath });
  assert.equal(restoredA.getRecipe('temp-rollout-recipe'), null);
  assert.equal(restoredA.getOperation('op-legacy-01')?.effect, 'applied');
  assert.equal(restoredA.getApproval('apr-legacy-01')?.status, 'consumed');
  assert.equal(restoredA.getRecipe('legacy-checkout')?.successCount, 7);
  restoredA.close();

  // 4. 双恢复演练 B：模拟磁盘坏库 -> 自动隔离 .corrupt.* 重建 -> 再次从备份恢复全部历史记录
  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
  await writeFile(dbPath, 'CORRUPT_SQLITE_BYTES_FOR_RECOVERY_DRILL', 'utf8');
  const quarantined = openStateKernel({ dbPath });
  assert.equal(quarantined.inspectHealth().recoveredFromCorruption, true);
  assert.equal(quarantined.getRecipe('legacy-checkout'), null);
  quarantined.close();
  const dirFiles = await readdir(dir);
  assert.ok(dirFiles.some(name => name.includes('.corrupt.')), 'corrupt DB must be quarantined rather than silently deleted');

  await rm(`${dbPath}-wal`, { force: true });
  await rm(`${dbPath}-shm`, { force: true });
  await copyFile(backupPath, dbPath);
  const restoredB = openStateKernel({ dbPath });
  assert.equal(restoredB.inspectHealth().recoveredFromCorruption, false);
  assert.equal(restoredB.getOperation('op-legacy-01')?.traceId, 'tr_01');
  assert.equal(restoredB.getApproval('apr-legacy-01')?.decision, 'approve_once');
  assert.equal(restoredB.getRecipe('legacy-checkout')?.version, 2);

  // Relaxed approval mode bypasses high require_approval rules while still blocking critical/deny
  restoredB.setApprovalPolicyMode('relaxed');
  const { evaluatePolicyGate } = await import('./state-kernel.mjs');
  const relaxedHigh = evaluatePolicyGate({
    domain: 'browser',
    text: '点击确认支付 ¥50',
    kernel: restoredB,
  });
  assert.equal(relaxedHigh.allowed, true);
  assert.equal(relaxedHigh.relaxedPolicyBypass, 'builtin:payment-guard');
  restoredB.upsertPolicyRule({
    ruleId: 'test:critical-wipe',
    domain: 'desktop',
    matchPattern: 'wipe_prod_cluster',
    action: 'require_human_approval',
    riskLevel: 'critical',
  });
  const criticalStillBlocked = evaluatePolicyGate({
    domain: 'desktop',
    text: 'wipe_prod_cluster',
    kernel: restoredB,
  });
  assert.equal(criticalStillBlocked.allowed, false);
  assert.equal(criticalStillBlocked.approvalRequired, true);
  restoredB.close();
});

test('built-in gates distinguish observations from high-risk actions and preserve custom rules', () => {
  const kernel = openStateKernel({ dbPath: ':memory:' });
  try {
    for (const domain of ['browser', 'desktop']) {
      for (const text of ['查看“确认支付”按钮', '检查永久删除按钮是否可见', 'Find the Pay Now button', 'read Delete permanently label']) {
        assert.equal(evaluatePolicyGate({ domain, text, kernel }).allowed, true);
      }
      for (const text of ['点击确认支付', '查看永久删除按钮，然后点击', 'Place order', 'click Pay Now']) {
        assert.equal(evaluatePolicyGate({ domain, text, kernel }).approvalRequired, true);
      }
      for (const text of ['确认支付', '永久删除']) {
        const batches = domain === 'browser'
          ? [
            [{ op: 'read', selector: '#confirm', text }, { op: 'click', selector: '#confirm' }],
            [{ op: 'wait', text }, { op: 'press', key: 'Enter' }],
          ]
          : [[{ action: 'wait', text }, { action: 'ax_press', elementId: 'confirm' }]];
        for (const steps of batches) {
          assert.equal(evaluatePolicyGate({ domain, steps, kernel }).approvalRequired, true);
        }
      }
    }
    kernel.upsertPolicyRule({ ruleId: 'custom', matchPattern: '查看永久删除', action: 'deny' });
    assert.equal(evaluatePolicyGate({ domain: 'browser', text: '查看永久删除按钮', kernel }).code, 'POLICY_DENIED');
  } finally {
    kernel.close();
  }
});

test('Hub reports SDK validation errors without overriding structured write outcomes', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-invalid-'));
  const text = 'MCP error -32602: Input validation error: Invalid arguments for tool browser_batch: Invalid input at steps[0]';
  const result = { isError: true, content: [{ type: 'text', text }] };
  const hub = createAapHub({ env: { AAP_DATA_DIR: dir }, kernel: openStateKernel({ dbPath: ':memory:' }), callDownstream: async () => result });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const query = () => hub.callTool('browser_task', { goal: 'read', startUrl: 'https://fixture.test', advanced: { steps: [{ op: 'read' }] } });
  const invalid = await query();
  assert.equal(invalid.structuredContent.error.code, 'INVALID_PARAMS');
  assert.equal(invalid.structuredContent.effect, 'not_dispatched');
  assert.equal(JSON.parse(invalid.content[0].text).error.message, text);
  result.structuredContent = { code: 'BATCH_EVAL_FAILED', effect: 'unknown', completedSteps: 1 };
  const failed = await query();
  assert.equal(failed.structuredContent.effect, 'unknown');
  assert.equal(failed.structuredContent.completedSteps, 1);
  const { entries } = await readJsonlTolerant(path.join(dir, 'traces', 'hub', 'index.jsonl'));
  assert.deepEqual(entries.map(r => r.errorCode), ['INVALID_PARAMS', 'BATCH_EVAL_FAILED']);
});

test('resume status resolves a downstream or parent trace without mutating or guessing the operation', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-resume-'));
  const kernel = openStateKernel({ dbPath: ':memory:' });
  const hub = createAapHub({ kernel, env: { AAP_DATA_DIR: dir } });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const parentTraceId = 'hub_parent_0001';
  const traceId = 'browser_child_0001';
  const folder = path.join(dir, 'mcp', 'browser_task', 'browser-recovery', 'traces');
  await mkdir(folder, { recursive: true });
  await writeFile(path.join(folder, 'index.jsonl'), JSON.stringify({ ts: new Date().toISOString(), traceId, parentTraceId, tool: 'browser_task', ok: false }));
  const op = kernel.upsertOperation({ operationId: 'browser_implicit:demo', traceId, domain: 'browser', state: 'dispatching', effect: 'unknown' });
  const query = async id => (await hub.callTool('aap_resume', { op: 'status', traceId: id })).structuredContent;
  assert.deepEqual((await query(traceId)).operation, op);
  const index = path.join(folder, 'index.jsonl');
  const original = await readFile(index, 'utf8');
  const padding = JSON.stringify({ traceId: 'padding_0001', note: 'x'.repeat(850) });
  await writeFile(index, [original, original, 'broken', ...Array(5100).fill(padding)].join('\n'));
  assert.deepEqual((await query(parentTraceId)).operation, op);
  const hubFolder = path.join(dir, 'traces', 'hub');
  await writeFile(path.join(hubFolder, 'index.jsonl'), JSON.stringify({ traceId: 'hub_old_0001', childTraceIds: [traceId] }));
  assert.deepEqual((await query('hub_old_0001')).operation, op);
  assert.equal((await query('../invalid')).error.code, 'INVALID_TRACE_ID');
  assert.equal((await query('hub_missing_id')).error.code, 'OPERATION_NOT_FOUND');
  kernel.upsertOperation({ operationId: 'second', traceId, domain: 'browser', state: 'unknown', effect: 'unknown' });
  assert.equal((await query(traceId)).error.code, 'AMBIGUOUS_OPERATION');
  assert.equal((await query(parentTraceId)).error.code, 'AMBIGUOUS_OPERATION');
  assert.deepEqual(kernel.getOperation(op.operationId), op);
});

test('Hub cancels a silent MCP after bounded grace without confusing a concurrent request', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-silent-cancel-'));
  const fake = path.join(dir, 'silent.mjs');
  await writeFile(fake, `
    import { createInterface } from 'node:readline';
    const send = value => console.log(JSON.stringify(value));
    let progressToken;
    createInterface({ input: process.stdin }).on('line', line => {
      const { method, params, id } = JSON.parse(line);
      if (method === 'initialize') send({ id, result: {} });
      if (method === 'tools/call') {
        if (params.arguments.goal === 'probe') return send({ id, result: { structuredContent: { ok: true } } });
        progressToken = params._meta.progressToken;
        send({ method: 'notifications/progress', params: { progressToken, progress: 1 } });
      }
      if (method === 'notifications/cancelled') {
        send({ method: 'notifications/progress', params: { progressToken, progress: 2 } });
        // MCP SDK may omit the final response after cancellation.
      }
    });
  `);
  let ready;
  const started = new Promise(resolve => { ready = resolve; });
  const hub = createAapHub({
    kernel: openStateKernel({ dbPath: ':memory:' }), env: { ...process.env, AAP_DATA_DIR: dir },
    downstreamEntries: { browser: fake }, sendToClient: ready,
  });
  t.after(async () => { await hub.close(); await rm(dir, { recursive: true, force: true }); });
  const call = (id, goal) => hub.handleJsonRpc({ id, method: 'tools/call', params: {
    name: 'browser_task', arguments: { goal, mode: 'interactive' }, _meta: { progressToken: id },
  } });
  const pending = call(10, 'change');
  await started;
  const cancel = requestId => hub.handleJsonRpc({ method: 'notifications/cancelled', params: { requestId } });
  await cancel(10);
  await cancel(10);
  assert.equal((await call(11, 'probe')).result.structuredContent.ok, true);
  const reply = await Promise.race([pending, new Promise(resolve => setTimeout(resolve, 3000).unref())]);
  assert.ok(reply, 'silent cancellation must not wait for the RPC deadline');
  assert.equal(reply.result.structuredContent.error.code, 'TASK_CANCELLED');
  assert.equal(reply.result.structuredContent.effect, 'unknown');
  assert.ok(reply.result.structuredContent.hubTraceId);
  const immediate = call(12, 'probe');
  await cancel(12);
  const early = (await immediate).result.structuredContent;
  assert.equal(early.error.code, 'TASK_CANCELLED');
  assert.equal(early.effect, 'not_dispatched');
});

test('Top-10 #1/#5/#8/#10: Hub direct fast-paths, shield telemetry noise filter, eval_action skeleton hash & stale ledger sweep', async t => {
  const dir = await mkdtemp(path.join(tmpdir(), 'aap-top10-shared-'));
  const env = { ...process.env, AAP_DATA_DIR: dir };
  const kernel = openStateKernel({ env });
  const calls = [];
  const hub = createAapHub({
    kernel,
    env,
    probeGateway: async () => ({ available: false, gatewayUrl: 'http://127.0.0.1:19999/v1/messages' }),
    callDownstream: async (domain, toolName, args, opts) => {
      calls.push({ domain, toolName, args, meta: opts?.meta });
      return {
        structuredContent: { ok: true, tool: toolName, args, steps: [{ op: 'read', text: 'ok' }] },
        content: [{ type: 'text', text: JSON.stringify({ ok: true, tool: toolName }) }],
      };
    },
  });
  t.after(async () => {
    await hub.close();
    await rm(dir, { recursive: true, force: true });
  });

  // #1 Hub direct zero-LLM fast-paths: advanced.steps / screenshotOnly / inspect / extract + aap_discover(browser.fast_path)
  const fastDisc = (await hub.callTool('aap_discover', { topic: 'browser.fast_path' })).structuredContent;
  assert.equal(fastDisc.topic, 'browser.fast_path');
  assert.ok(fastDisc.example?.batchSteps && fastDisc.example?.screenshotOnly && fastDisc.example?.extractOnly);

  const batchFast = (await hub.callTool('browser_task', {
    goal: 'Run deterministic steps',
    startUrl: 'https://portal.test/orders',
    advanced: { steps: [{ op: 'read', selector: '#status' }] },
  })).structuredContent;
  assert.equal(batchFast.executionPath, 'batch_fast_path');
  assert.equal(calls.at(-1).toolName, 'browser_batch');

  const inspectFast = (await hub.callTool('browser_task', {
    goal: 'Capture full page screenshot',
    startUrl: 'https://portal.test/orders',
    advanced: { screenshotOnly: true, inspect: { fullPage: true, includeAudit: true } },
  })).structuredContent;
  assert.equal(inspectFast.executionPath, 'inspect_fast_path');
  assert.equal(calls.at(-1).toolName, 'browser_inspect');
  assert.equal(calls.at(-1).args.fullPage, true);
  assert.equal(calls.at(-1).args.includeAudit, true);

  const extractFast = (await hub.callTool('browser_task', {
    goal: 'Extract page headings',
    startUrl: 'https://portal.test/orders',
    advanced: { extract: { selectors: ['h1'], includeInteractive: true } },
  })).structuredContent;
  assert.equal(extractFast.executionPath, 'extract_fast_path');
  assert.equal(calls.at(-1).toolName, 'browser_extract');
  assert.deepEqual(calls.at(-1).args.selectors, ['h1']);
  assert.equal(calls.at(-1).args.includeInteractive, true);

  // #8 Recipe fast-path propagates recipeName into downstream meta & hub trace index
  kernel.saveRecipe({
    name: 'fast-order-read',
    domain: 'browser',
    steps: [{ op: 'read', selector: '#status' }],
  });
  await hub.callTool('browser_task', {
    goal: 'Read order via recipe',
    startUrl: 'https://portal.test/orders',
    advanced: { recipe: 'fast-order-read' },
  });
  assert.equal(calls.at(-1).meta?.aapTrace?.recipeName, 'fast-order-read');

  // #8 Distinct eval_action code snippets produce distinct skeletonHash (no collision), whitespace-only changes still merge
  const skA = computeRecipeSkeleton('browser', [{ op: 'eval_action', code: 'return document.title;' }]);
  const skAWhitespace = computeRecipeSkeleton('browser', [{ op: 'eval_action', code: 'return   document.title;' }]);
  const skB = computeRecipeSkeleton('browser', [{ op: 'eval_action', code: 'return document.querySelectorAll("tr").length;' }]);
  assert.equal(skA.skeletonHash, skAWhitespace.skeletonHash);
  assert.notEqual(skA.skeletonHash, skB.skeletonHash);

  // #5 Telemetry/heartbeat/paginated read-only POST list pass-through while real mutations stay blocked
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/api/v1/telemetry/collect', postData: '{"e":1}' }).mutating, false);
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/api/heartbeat', postData: '{}' }).mutating, false);
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/api/orders/list', postData: JSON.stringify({ page: 1, pageSize: 20, filters: { status: 'open' } }) }).mutating, false);
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/api/orders/create', postData: JSON.stringify({ title: 'New' }) }).mutating, true);
  assert.equal(classifyNetworkSideEffect({ method: 'POST', url: 'https://app.test/api/orders/list', postData: JSON.stringify({ page: 1, delete: true }) }).mutating, true);
  const shieldEval = createMockRouteEvaluator(buildReadOnlyNetworkShieldRoutes());
  assert.equal(shieldEval.evaluate({
    phase: 'request',
    request: { url: 'https://app.test/api/telemetry/batch', method: 'POST', headers: { 'content-type': 'application/json' }, postData: '{"events":[]}' },
  }).action, 'continue');
  assert.equal(shieldEval.evaluate({
    phase: 'request',
    request: { url: 'https://app.test/api/orders/list', method: 'POST', headers: { 'content-type': 'application/json' }, postData: '{"page":1,"limit":50}' },
  }).action, 'continue');
  assert.equal(shieldEval.evaluate({
    phase: 'request',
    request: { url: 'https://app.test/api/orders/delete', method: 'POST', headers: { 'content-type': 'application/json' }, postData: '{"id":1}' },
  }).status, 403);

  // #10 GC expires approvals but preserves unresolved writes regardless of age or ID source
  const baseNow = Date.now();
  const expiredTicket = kernel.issueApproval({ operationId: 'op-exp-1', kind: 'dry_run_guard', actionSummary: 'old', ttlMs: 1_000 });
  const freshTicket = kernel.issueApproval({ operationId: 'op-fresh-1', kind: 'dry_run_guard', actionSummary: 'fresh', ttlMs: 3_600_000 });
  kernel.upsertOperation({ operationId: 'browser_implicit:stale001', domain: 'browser', state: 'dispatching', effect: 'unknown', traceId: 't-stale' });
  kernel.upsertOperation({ operationId: 'explicit-op-1', domain: 'browser', state: 'dispatching', effect: 'unknown', traceId: 't-exp' });

  const futureNow = baseNow + 25 * 3600 * 1000;
  const drySweep = kernel.sweepStaleLedger({ dryRun: true, nowMs: futureNow });
  assert.ok(drySweep.expiredApprovals.includes(expiredTicket.approvalId));
  assert.deepEqual(drySweep.cleanedImplicitDispatching, []);
  assert.equal(drySweep.unresolvedImplicitOperations, 1);
  assert.equal(drySweep.unresolvedExplicitOperations, 1);
  assert.equal(kernel.getApproval(expiredTicket.approvalId).status, 'pending');

  const realSweep = kernel.sweepStaleLedger({ dryRun: false, nowMs: expiredTicket.expiresAt + 1_000 });
  assert.deepEqual(realSweep.expiredApprovals, [expiredTicket.approvalId]);
  assert.equal(kernel.getApproval(expiredTicket.approvalId).status, 'expired');
  assert.equal(kernel.getApproval(freshTicket.approvalId).status, 'pending');
  assert.ok(kernel.getOperation('browser_implicit:stale001'), 'fresh implicit op must not be deleted yet');

  const after25h = kernel.sweepStaleLedger({ dryRun: false, nowMs: futureNow });
  assert.deepEqual(after25h.cleanedImplicitDispatching, []);
  assert.equal(after25h.unresolvedImplicitOperations, 1);
  assert.equal(kernel.getOperation('browser_implicit:stale001').effect, 'unknown');
  assert.equal(kernel.reserveOperation({ operationId: 'browser_implicit:stale001', domain: 'browser' }).code, 'RECONCILIATION_REQUIRED');
  assert.ok(kernel.getOperation('explicit-op-1'), 'explicit user operationId must remain for human reconciliation');
  assert.equal(after25h.unresolvedExplicitOperations, 1);
});
