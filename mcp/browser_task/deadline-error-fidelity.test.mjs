import assert from 'node:assert/strict';
import { mkdtemp, rm } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { test } from 'node:test';
import { runBrowserTaskWithinDeadline } from './browser-task-execution.mjs';

/**
 * 死线到点时，内层的真实错误不能被通用超时文案盖掉。
 *
 * 基准里 12 个失败任务全报同一句 "reached its deadline or was cancelled"，
 * elapsedMs 精确等于预算——排查时完全看不出卡在哪一步：是打开浏览器、
 * 首次模型请求、还是 idle watchdog。
 *
 * 原因是 Promise.race：deadline 一响，cancelled 立刻 resolve，
 * 内层还在分类错误的那条路径根本没机会返回。
 *
 * 每个用例用独立的 recoveryRoot：这个目录里有按操作 ID 的锁，
 * 共用会让第二个用例直接撞上 "Another request owns this operation."
 */

const budget = (ms) => ({ budgetMs: ms, idleTimeoutMs: 20_000, complexity: 'test', reason: 'test' });
const args = { startUrl: 'http://127.0.0.1:5174/' };

async function withRoot(fn) {
  // 目录名带随机后缀：node --test 会并发跑不同文件的用例，
  // 而 runCheckedBrowserTask 内部有跨进程的操作锁文件，同名目录会互相干扰。
  const root = await mkdtemp(path.join(tmpdir(), `aap-deadline-${process.pid}-${Math.random().toString(36).slice(2, 8)}-`));
  try {
    return await fn(root);
  } finally {
    await rm(root, { recursive: true, force: true }).catch(() => {});
  }
}

test('内层在死线后给出结构化错误时，用它而不是通用超时文案', () => withRoot(async root => {
  // 内层在收到 abort 后立刻返回分类好的错误——这是真实行为：
  // signal.throwIfAborted() / guard 检查会让内层在一个事件循环内抛出或返回。
  //
  // 时间余量要拉开：全量跑时机器负载高，40/60 这种紧邻值会让
  // "deadline 是否已触发"变成竞态，测试随机失败。sleep 10ms、预算 400ms，
  // 内层必然在 deadline 之前主动抛错，测的就是"错误码不被通用文案覆盖"这一点。
  const result = await runBrowserTaskWithinDeadline(
    root,
    async () => {
      await new Promise(r => setTimeout(r, 10));
      throw Object.assign(new Error('Browser task stalled (no progress for 40s)'), { code: 'BROWSER_STALLED' });
    },
    args,
    new AbortController().signal,
    budget(400),
  );
  assert.equal(result.isError, true);
  const err = result.structuredContent.error;
  // 关键是不要退化成笼统的 TASK_TIMEOUT_OR_CANCELLED
  assert.notEqual(err.code, 'TASK_TIMEOUT_OR_CANCELLED',
    '内层已经给出了真实原因，不该被通用超时文案盖掉；实际 ' + err.code);
  assert.match(String(err.message), /stalled|BROWSER_STALLED/i);
}));

test('内层没在宽限内返回时，退回通用超时文案而不是永远挂着', () => withRoot(async root => {
  const started = Date.now();
  const result = await runBrowserTaskWithinDeadline(
    root,
    async () => {
      // 永不返回：模拟真正卡死的底层
      await new Promise(() => {});
    },
    args,
    new AbortController().signal,
    budget(60),
  );
  const elapsed = Date.now() - started;
  assert.equal(result.isError, true);
  assert.match(result.structuredContent.error.message, /deadline|cancelled/);
  assert.ok(elapsed < 4000, `宽限过后必须返回，实际等了 ${elapsed}ms`);
}));

test('内层正常返回时不额外等待', () => withRoot(async root => {
  const started = Date.now();
  const result = await runBrowserTaskWithinDeadline(
    root,
    async () => ({ isError: false, structuredContent: { answer: 'ok' } }),
    args,
    new AbortController().signal,
    budget(5000),
  );
  assert.equal(result.isError, false);
  assert.ok(Date.now() - started < 1500, '正常路径不应被宽限逻辑拖慢');
}));

test('调用方主动取消时返回 TASK_CANCELLED 而非笼统超时', () => withRoot(async root => {
  const caller = new AbortController();
  setTimeout(() => caller.abort(new DOMException('Caller cancelled', 'AbortError')), 20);
  const result = await runBrowserTaskWithinDeadline(
    root,
    async () => {
      await new Promise(() => {});
    },
    args,
    caller.signal,
    budget(5000),
  );
  assert.equal(result.isError, true);
  assert.equal(result.structuredContent.error.code, 'TASK_CANCELLED');
}));
