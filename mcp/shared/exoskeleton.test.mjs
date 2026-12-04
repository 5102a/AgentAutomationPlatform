import assert from 'node:assert/strict';
import { once } from 'node:events';
import { createServer } from 'node:http';
import { mkdtemp, readdir, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { acquireCrossProcessLease, sweepStaleLeases } from './cross-process-lease.mjs';
import { atomicWriteJson, mergePreservingEnvelope, readJsonlTolerant, readVersionedJson } from './atomic-fs.mjs';
import { pruneExpiredArtifacts, rotateJsonlIfOversized } from './artifact-gc.mjs';
import { callAnthropicMessages, destroySharedMessageAgents } from './messages-client.mjs';
import { compileRecipeFromTraceEvents, openStateKernel, renderRecipeSteps } from './state-kernel.mjs';
import { createAapHub } from '../hub.mjs';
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

test('aap hub exposes compact <=6KB tool surface, recipe replay, and policy HITL re-entry', async t => {
  const kernel = openStateKernel({ dbPath: ':memory:' });
  const calls = [];
  const hub = createAapHub({
    kernel,
    callDownstream: async (kind, toolName, args) => {
      calls.push({ kind, toolName, args });
      return { content: [{ type: 'text', text: JSON.stringify({ ok: true, kind, toolName, args }) }] };
    },
  });
  t.after(async () => { await hub.close(); });

  // 1. 验证 MCP JSON-RPC initialize + tools/list 精简体积 < 6KB
  const initReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 1, method: 'initialize', params: {} });
  assert.equal(initReply.result.serverInfo.name, 'aap_exoskeleton');
  const listedReply = await hub.handleJsonRpc({ jsonrpc: '2.0', id: 2, method: 'tools/list', params: {} });
  const tools = listedReply.result.tools;
  assert.equal(tools.length, 10);
  const schemaBytes = Buffer.byteLength(JSON.stringify(tools), 'utf8');
  assert.ok(schemaBytes < 6_000, `Expected compact Hub schema < 6KB, got ${schemaBytes}B`);

  // 2. 验证按需披露高级参数文档
  const mockDoc = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 3, method: 'tools/call', params: { name: 'aap_discover', arguments: { topic: 'browser.mock' } } })).result;
  assert.match(mockDoc.content[0].text, /mockRoutes/);

  // 3. 验证确定性配方参数化回放
  kernel.saveRecipe({
    name: 'export-report',
    domain: 'browser',
    steps: [
      { op: 'goto', url: 'https://erp.example.com/report?week={{week}}' },
      { op: 'click', selector: '#export-btn' },
    ],
  });
  const batchRes = (await hub.handleJsonRpc({ jsonrpc: '2.0', id: 4, method: 'tools/call', params: { name: 'browser_batch', arguments: { recipe: 'export-report', params: { week: '2026-W49' } } } })).result;
  assert.equal(batchRes.isError, undefined);
  assert.equal(calls[0].toolName, 'browser_batch');
  assert.equal(calls[0].args.startUrl, 'https://erp.example.com/report?week=2026-W49');

  // 4. 验证高危付款操作自动拦截 -> aap_resume 批准 -> 携票原地重入放行
  const blocked = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 5,
    method: 'tools/call',
    params: { name: 'browser_task', arguments: { goal: '核对购物车并点击确认支付 ¥199', startUrl: 'https://shop.example.com/checkout', operationId: 'order-99' } },
  })).result;
  const blockedData = JSON.parse(blocked.content[0].text);
  assert.equal(blockedData.status, 'approval_required');
  assert.equal(calls.length, 1);

  const approved = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 6,
    method: 'tools/call',
    params: { name: 'aap_resume', arguments: { op: 'decide', approvalId: blockedData.approvalId, decision: 'approve_once' } },
  })).result;
  assert.equal(JSON.parse(approved.content[0].text).ok, true);

  const resumed = (await hub.handleJsonRpc({
    jsonrpc: '2.0',
    id: 7,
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
  assert.equal(calls.length, 2);
  assert.equal(kernel.getOperation('order-99').effect, 'applied');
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
