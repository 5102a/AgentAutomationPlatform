import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * 启动阶段的快照竞态不该让整条任务失败，失败信息也不该被抹平。
 *
 * 两个真实问题连在一起：
 * 1) 任务刚创建、页面还在导航时采集快照，每次都在 ~786ms 抛 SNAPSHOT_CHANGED，
 *    整条任务还没做任何动作就死了。
 * 2) 这个明确可读的错误到了调用方手上变成一句笼统的
 *    "Browser execution ended before the requested result could be verified"，
 *    既不知道原因，也判断不出该重试还是该换做法。
 */

const snapshotSource = await readFile(new URL('./stagehand-paired-browser.mjs', import.meta.url), 'utf8');
const serverSource = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');

test('快照对 SNAPSHOT_CHANGED 竞态重试一次，且只重试一次', () => {
  assert.match(snapshotSource, /raced/, '应当识别 SNAPSHOT_CHANGED 竞态');
  assert.match(snapshotSource, /attempt >= 1/, '重试必须有上限，不能无限循环');
  assert.match(snapshotSource, /captureOnce/, '采集逻辑应抽出为可重试的单次函数');
});

test('重试前先等页面稳定，而不是立刻重试', () => {
  const idx = snapshotSource.indexOf('raced');
  const tail = snapshotSource.slice(idx, idx + 400);
  assert.match(tail, /waitForLoadState/, '应当等待文档加载状态稳定');
});

test('非竞态错误不重试，直接抛出', () => {
  assert.match(snapshotSource, /if \(!raced \|\| attempt >= 1\) throw error;/, '非 SNAPSHOT_CHANGED 错误必须立刻抛出');
});

test('SNAPSHOT_CHANGED 重试必须丢弃过期 knownUrl，且 run 使用同文档路径比对容忍 SPA query/hash 更新', () => {
  assert.match(snapshotSource, /attempt === 0 \? knownUrl : null/, '重试时必须清空旧 knownUrl 以便重新读取导航后的最新 URL');
  assert.match(snapshotSource, /!isSameDocumentUrl\(latest\.url, startPageUrl\)/, 'run 应使用同文档比对而非死板全串比对');
});

test('最终失败分支保留原始错误信息，而不是写死通用文案', () => {
  // 定位到 browserFailure(...) 的实参位置，而不是注释里提到的那个词
  const idx = serverSource.indexOf("isCallerCancel ? 'TASK_CANCELLED' : 'TASK_TIMEOUT_OR_CANCELLED'");
  assert.ok(idx > 0, '应当能定位到最终失败分支');
  const tail = serverSource.slice(idx, idx + 700);
  assert.match(tail, /message && message\.trim\(\)/, '应当把原始 message 透传给调用方');
  assert.match(tail, /Browser execution ended before the requested result could be verified\./, '仅在无信息时才回退到通用文案');
});
