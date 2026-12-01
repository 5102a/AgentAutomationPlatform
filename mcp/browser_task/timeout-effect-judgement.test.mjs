import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * 超时判定不能把"什么都没做"报成"可能有写操作"。
 *
 * 真实误判：A14（筛选控件点击）与 A20（跨分区筛选保持）压测时都被
 * 报成 RECONCILIATION_REQUIRED——"可能有写操作到达站点，需人工核对"。
 * 但它们只是筛选点击，写请求还被 mock 全程拦着，一个写动作都没到过站点。
 *
 * 根因是 unresolvedPrior 初始化为 true，而它在读到 ledger 之前
 * 无从判断。如果超时发生在读 ledger 之前（打开浏览器阶段），
 * 就会把"本次调用一个动作都没派发"误报成"副作用未知"。
 */

const source = await readFile(new URL('./browser-task-execution.mjs', import.meta.url), 'utf8');

test('mayHaveEffect 在读到 ledger 之前只依据实际的 guard 派发状态', () => {
  const idx = source.indexOf('status.mayHaveEffect = () =>');
  assert.ok(idx > 0, '应当存在 mayHaveEffect 定义');
  const body = source.slice(idx, idx + 400);
  assert.match(body, /ledgerRead/, '判定必须区分"读 ledger 之前"与之后');
  assert.match(body, /guard\?\.dispatched\(\)/, '未读 ledger 时应回落到真实的派发状态');
});

test('读到 ledger 后才启用 unresolvedPrior 的保守判定', () => {
  const assign = source.indexOf('unresolvedPrior = [');
  const flag = source.indexOf('ledgerRead = true');
  assert.ok(assign > 0 && flag > 0);
  assert.ok(Math.abs(assign - flag) < 200, '两者应当在同一处一起更新，避免状态不同步');
});

test('unresolvedPrior 仍然默认保守，不会漏掉真实的重放风险', () => {
  assert.match(source, /let unresolvedPrior = true/, '初始值必须保守');
});
