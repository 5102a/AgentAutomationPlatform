import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * "keys" 操作：在当前焦点上批量按键，不需要目标元素。
 *
 * 真实问题：纯键盘任务（连续 Tab 遍历焦点）每一步都会改变焦点，
 * 而 "press" 要求先有目标 id——于是按 N 次 Tab 就要做 N 次快照，
 * 一个"记录焦点顺序"的任务能烧掉几十轮预算，最终撞上轮次上限被判定失败。
 *
 * 这个操作让整个按键序列一次走完，把 N 轮压到 1 轮。
 */

const contract = await readFile(new URL('./stagehand/facade/contract.js', import.meta.url), 'utf8');
const browser = await readFile(new URL('./stagehand-paired-browser.mjs', import.meta.url), 'utf8');

test('schema 里声明了不带 id 的 keys 操作', () => {
  assert.match(contract, /op: z\.literal\("keys"\)/, '应当存在 keys 操作');
  const block = /op: z\.literal\("keys"\)[\s\S]{0,400}?\}\),/.exec(contract)?.[0] ?? '';
  assert.match(block, /keys: z\.array/, '应当接受按键数组');
  assert.doesNotMatch(block, /\bid: z\.string/, 'keys 不应要求目标 id');
});

test('按键数量有上限，避免一次派发过多', () => {
  const block = /op: z\.literal\("keys"\)[\s\S]{0,400}?\}\),/.exec(contract)?.[0] ?? '';
  assert.match(block, /\.max\(\d+\)/, '按键数组必须有上限');
});

test('keys 在 XPath 解析之前被分流', () => {
  const keysIdx = browser.indexOf("action.op !== 'keys'");
  const resolveIdx = browser.indexOf('const resolvedXPaths');
  assert.ok(keysIdx > 0, '应当有 keys 的分流');
  assert.ok(resolveIdx > 0);
  assert.ok(keysIdx < resolveIdx, 'keys 必须先于 XPath 解析处理，否则会因缺 id 报 TARGET_IDENTITY_CHANGED');
});

test('keys 派发之间留出事件循环，让焦点先移动', () => {
  const seg = browser.slice(browser.indexOf("action.op !== 'keys'"), browser.indexOf('const resolvedXPaths'));
  assert.match(seg, /page\.keyPress\(key\)/, '应当逐个派发按键');
  assert.match(seg, /setTimeout/, '必须等待焦点切换，否则下一个键会落到旧元素上');
});

test('纯 keys 批次结束后返回新快照，而不是空结果', () => {
  const seg = browser.slice(browser.indexOf("action.op !== 'keys'"), browser.indexOf('const resolvedXPaths'));
  assert.match(seg, /takeSnapshot/, '应当返回快照，让调用方看到按键后的状态');
});
