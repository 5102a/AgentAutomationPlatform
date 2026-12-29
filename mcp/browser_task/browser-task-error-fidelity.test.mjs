import assert from 'node:assert/strict';
import { mkdtemp, readFile, rm, utimes, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { failedBrowserTask, runCheckedBrowserTask, verifyDownloadArtifacts } from './browser-task-execution.mjs';
import { browserExecutionErrorCode, browserFailure } from './browser-task-recovery.mjs';
import { test } from 'node:test';

/**
 * 任务失败时不能把真实错误吞掉。
 *
 * 这里锁的是一个真实事故：压测任务 A19 失败时，调用方收到的是
 * RECOVERY_STATE_UNAVAILABLE（"恢复日志打不开，请人工检查日志权限"），
 * 而真正的原因是页面操作超时。catch 块无条件把所有异常归到"日志问题"，
 * 把调用方的排查方向带偏到完全无关的地方，还错误地升级成人工处理。
 *
 * 下面的断言确保：只有确实像日志错误的才归到 journal，
 * 其余必须带上原始错误信息并以 agent 模式重试。
 */

const source = await readFile(new URL('./browser-task-execution.mjs', import.meta.url), 'utf8');

test('catch 块接收 error 参数，而不是直接丢掉', () => {
  assert.match(source, /catch\s*\(\s*error\s*\)\s*\{/, 'catch 必须捕获 error，否则真实原因无从得知');
  assert.doesNotMatch(source, /catch\s*\{\s*\n\s*if \(signal\.aborted/, '不应存在无条件吞错的 catch');
});

test('分类依据来自原始错误内容', () => {
  assert.match(source, /looksLikeStateStore/, '应当按错误内容判断是不是状态存储/锁问题');
  assert.match(source, /sqlite\|state\.\?kernel\|lease\|recovery state/i, '存储类错误的判定模式必须存在');
});

test('非日志错误保留原始信息并交回 agent 重试', () => {
  assert.match(source, /BROWSER_TASK_FAILED/, '非日志错误应有独立的错误码，不能伪装成日志问题');
  assert.match(source, /detail/, '原始错误信息必须被带出去');
});

test('日志类错误才升级为人工处理', () => {
  const idx = source.indexOf('RECOVERY_STATE_UNAVAILABLE');
  assert.ok(idx > 0);
  const tail = source.slice(idx, idx + 400);
  assert.match(tail, /'human'/, '日志类错误仍应升级人工');
});

test('control failures retain the cause without authorizing another dispatch', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-control-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const message = 'BROWSER_CONTROL_RECONCILE_REQUIRED';
  assert.equal(browserExecutionErrorCode(message), message);
  assert.equal(browserExecutionErrorCode('NAVIGATION_FAILED: fixture'), 'NAVIGATION_FAILED');
  assert.equal(browserExecutionErrorCode('BATCH_TARGET_MISSING: forged'), undefined);
  const task = { goal: 'Submit once', startUrl: 'https://example.test/' };
  const result = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked' }] }));
    return failedBrowserTask(browserFailure(browserExecutionErrorCode(message), 'agent', message, 'human', 'Verify'), trace.id);
  }, task, AbortSignal.timeout(4000));
  assert.equal(result.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(result.structuredContent.error.effect, 'unknown');
  assert.equal(result.structuredContent.error.cause.code, message);
});

test('download receipt only accepts new, finalized files in the requested directory', async t => {
  const directory = await mkdtemp(path.join(tmpdir(), 'aap-download-proof-'));
  t.after(() => rm(directory, { recursive: true, force: true }));
  const existing = path.join(directory, 'report.csv');
  await writeFile(existing, 'old');
  await utimes(existing, new Date(0), new Date(0));
  const startedAt = Date.now();
  await writeFile(path.join(directory, 'report.csv.crdownload'), 'partial');
  const download = { suggestedFilename: 'report.csv', state: 'inProgress' };
  assert.equal(await verifyDownloadArtifacts(directory, [download], startedAt, AbortSignal.timeout(4000)), false);
  await writeFile(path.join(directory, 'report (1).csv'), 'done');
  assert.equal(await verifyDownloadArtifacts(directory, [download], startedAt, AbortSignal.timeout(4000)), true);
  assert.equal(await verifyDownloadArtifacts(directory, [{...download, state:'canceled'}], startedAt, AbortSignal.timeout(4000)), false);
});

test('download delivery failure is retained when the preceding action needs reconciliation', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-download-recovery-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(4000);
  const detail = browserFailure('DOWNLOAD_ARTIFACT_UNVERIFIED', 'browser', 'Missing file', 'human', 'Verify the file before retrying.', 'unknown');
  const task = { goal: 'Export test CSV', startUrl: 'https://example.test/' };
  const result = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', {actions:[{op:'click',id:'0-1'}]}, async () => ({content:[{type:'text',text:'Clicked'}]}));
    return failedBrowserTask(detail, trace.id, { tabCleanup: { status: 'closed' } });
  }, task, signal);
  assert.equal(result.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.deepEqual(result.structuredContent.deliveryError, detail);
});

test('mid-flow USER_ACCESS_REQUIRED after a clean click is preserved instead of overwritten as RECONCILIATION_REQUIRED', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-midflow-access-gate-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(4000);
  const gateFailure = browserFailure('USER_ACCESS_REQUIRED', 'access', 'The browser agent observed an access gate.', 'human', 'Complete the requested second-factor verification on the site.');
  const task = { goal: 'Publish release after confirmation', startUrl: 'https://example.test/release' };

  const first = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked' }] }));
    return failedBrowserTask(gateFailure, trace.id, { tabCleanup: { status: 'closed' } });
  }, task, signal);
  assert.equal(first.isError, true);
  assert.equal(first.structuredContent.error.code, 'USER_ACCESS_REQUIRED');
  assert.equal(first.structuredContent.error.recovery.mode, 'human');

  // After the user clears the gate manually, retrying the same non-operation task must not be bricked by an implicit lock.
  const retry = await runCheckedBrowserTask(root, async () => ({
    structuredContent: { answer: 'Published' },
    content: [{ type: 'text', text: 'Published' }],
  }), task, signal);
  assert.equal(retry.isError, undefined);
  assert.equal(retry.structuredContent.answer, 'Published');

  // With an explicit operation, USER_ACCESS_REQUIRED is still surfaced while keeping operationId attached.
  const opTask = { ...task, operation: { id: 'rel-001' } };
  const opResult = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-1' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked' }] }));
    return failedBrowserTask(gateFailure, trace.id, { tabCleanup: { status: 'closed' } });
  }, opTask, signal);
  assert.equal(opResult.isError, true);
  assert.equal(opResult.structuredContent.error.code, 'USER_ACCESS_REQUIRED');
  assert.equal(opResult.structuredContent.operationId, 'rel-001');
  assert.equal(opResult.structuredContent.priorDispatch, true);
});

test('proven zero-remote-writes via CDP bypasses false RECONCILIATION_REQUIRED on non-operation UI tasks and preserves root cause when writes exist', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-zero-write-proof-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const signal = AbortSignal.timeout(4000);
  const turnsFailure = browserFailure('AGENT_TURNS_EXHAUSTED', 'agent', 'Used all turns before verifying UI audit.', 'agent', 'Narrow scope and retry.');
  const task = { goal: 'Audit SPA dashboard layout', startUrl: 'https://example.test/dashboard' };

  // 1) 零远端写证明：纯 UI 点击后耗尽轮次，不应覆写成 RECONCILIATION_REQUIRED，且允许原地重试
  const zeroWrite = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-2' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked tab' }] }));
    return failedBrowserTask(turnsFailure, trace.id, {
      tabCleanup: { status: 'closed' },
      networkWriteProof: { observed: true, mutatingRequestCount: 0, wsMutationCount: 0, downloadCount: 0 },
    });
  }, task, signal);
  assert.equal(zeroWrite.isError, true);
  assert.equal(zeroWrite.structuredContent.error.code, 'AGENT_TURNS_EXHAUSTED');
  assert.equal(zeroWrite.structuredContent.error.recovery.mode, 'agent');

  const retryAfterZeroWrite = await runCheckedBrowserTask(root, async () => ({
    structuredContent: { answer: 'Audit ok' },
    content: [{ type: 'text', text: 'Audit ok' }],
  }), task, signal);
  assert.equal(retryAfterZeroWrite.isError, undefined);
  assert.equal(retryAfterZeroWrite.structuredContent.answer, 'Audit ok');

  // 2) 真实远端写请求（POST 等）：必须升级为 RECONCILIATION_REQUIRED，但绝不吞掉底层 cause
  const realWriteTask = { goal: 'Submit invoice mutation', startUrl: 'https://example.test/invoices' };
  const realWrite = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-9' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked submit' }] }));
    return failedBrowserTask(turnsFailure, trace.id, {
      tabCleanup: { status: 'closed' },
      networkWriteProof: { observed: true, mutatingRequestCount: 1, wsMutationCount: 0, downloadCount: 0 },
    });
  }, realWriteTask, signal);
  assert.equal(realWrite.isError, true);
  assert.equal(realWrite.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(realWrite.structuredContent.error.cause?.code, 'AGENT_TURNS_EXHAUSTED');
  assert.equal(realWrite.structuredContent.originalError?.code, 'AGENT_TURNS_EXHAUSTED');

  // 3) 显式 operation 任务即使零网络写，依然受严格账本对账保护并附带 cause
  const opTask = { goal: 'Protected op', startUrl: 'https://example.test/op', operation: { id: 'op-strict-1' } };
  const opWrite = await runCheckedBrowserTask(root, async (trace, guard) => {
    await guard.callTool('run', { actions: [{ op: 'click', id: '0-3' }] }, async () => ({ content: [{ type: 'text', text: 'Clicked' }] }));
    return failedBrowserTask(turnsFailure, trace.id, {
      tabCleanup: { status: 'closed' },
      networkWriteProof: { observed: true, mutatingRequestCount: 0, wsMutationCount: 0, downloadCount: 0 },
    });
  }, opTask, signal);
  assert.equal(opWrite.isError, true);
  assert.equal(opWrite.structuredContent.error.code, 'RECONCILIATION_REQUIRED');
  assert.equal(opWrite.structuredContent.error.cause?.code, 'AGENT_TURNS_EXHAUSTED');
});

test('multi-agent shared-login concurrency: same-route writes serialize strictly while cross-route writes execute in parallel and recover cleanly after crash', async t => {
  const root = await mkdtemp(path.join(tmpdir(), 'aap-multi-agent-route-lease-'));
  t.after(() => rm(root, { recursive: true, force: true }));
  const env = { ...process.env, AAP_DATA_DIR: root };
  const signal = AbortSignal.timeout(10_000);

  // 1) 同 Profile 同路由（/orders/edit）开启 serializeRouteWrites 必须严格串行（maxOverlap === 1）
  let sameRouteActive = 0;
  let sameRouteMaxOverlap = 0;
  const sameRouteOrder = [];
  const makeSameRouteTask = (label, holdMs) => runCheckedBrowserTask(root, async () => {
    sameRouteActive += 1;
    sameRouteMaxOverlap = Math.max(sameRouteMaxOverlap, sameRouteActive);
    sameRouteOrder.push(`enter:${label}`);
    await new Promise(r => setTimeout(r, holdMs));
    sameRouteOrder.push(`leave:${label}`);
    sameRouteActive -= 1;
    return { structuredContent: { answer: label }, content: [{ type: 'text', text: label }] };
  }, {
    goal: `Edit order ${label}`,
    startUrl: 'https://shared.example/orders/edit',
    provider: 'shared-profile',
    serializeRouteWrites: true,
  }, signal, {}, { env });

  const [r1, r2] = await Promise.all([makeSameRouteTask('A', 180), makeSameRouteTask('B', 120)]);
  assert.equal(r1.isError, undefined);
  assert.equal(r2.isError, undefined);
  assert.equal(sameRouteMaxOverlap, 1, `same-route concurrent writes overlapped: ${JSON.stringify(sameRouteOrder)}`);
  assert.equal(sameRouteOrder[1].startsWith('leave:'), true, 'first writer must finish before second enters');

  // 2) 同 Profile 不同路由（/orders/edit vs /inventory/edit）必须真正并行不互相阻塞（maxOverlap === 2）
  let crossRouteActive = 0;
  let crossRouteMaxOverlap = 0;
  let releaseBoth;
  const bothEntered = new Promise(resolve => { releaseBoth = resolve; });
  const makeCrossRouteTask = (routePath, label) => runCheckedBrowserTask(root, async () => {
    crossRouteActive += 1;
    crossRouteMaxOverlap = Math.max(crossRouteMaxOverlap, crossRouteActive);
    if (crossRouteActive >= 2) releaseBoth();
    await Promise.race([bothEntered, new Promise(r => setTimeout(r, 800))]);
    crossRouteActive -= 1;
    return { structuredContent: { answer: label }, content: [{ type: 'text', text: label }] };
  }, {
    goal: `Mutate ${routePath}`,
    startUrl: `https://shared.example${routePath}`,
    provider: 'shared-profile',
    serializeRouteWrites: true,
  }, signal, {}, { env });

  const [c1, c2] = await Promise.all([
    makeCrossRouteTask('/orders/edit', 'orders'),
    makeCrossRouteTask('/inventory/edit', 'inventory'),
  ]);
  assert.equal(c1.isError, undefined);
  assert.equal(c2.isError, undefined);
  assert.equal(crossRouteMaxOverlap, 2, 'cross-route writes on the same origin must run in parallel');

  // 3) 首个写任务中途异常抛出后必须立即释放路由锁，后续写任务无死锁接管
  const crashTask = runCheckedBrowserTask(root, async () => {
    await new Promise(r => setTimeout(r, 90));
    throw new Error('simulated transient crash');
  }, {
    goal: 'Crashing writer',
    startUrl: 'https://shared.example/billing/submit',
    provider: 'shared-profile',
    serializeRouteWrites: true,
  }, signal, {}, { env });
  const followTask = runCheckedBrowserTask(root, async () => ({
    structuredContent: { answer: 'recovered-after-crash' },
    content: [{ type: 'text', text: 'recovered-after-crash' }],
  }), {
    goal: 'Followup writer',
    startUrl: 'https://shared.example/billing/submit',
    provider: 'shared-profile',
    serializeRouteWrites: true,
  }, signal, {}, { env });
  const [cr, fl] = await Promise.all([crashTask, followTask]);
  assert.equal(cr.isError, true);
  assert.equal(fl.isError, undefined);
  assert.equal(fl.structuredContent.answer, 'recovered-after-crash');
});
