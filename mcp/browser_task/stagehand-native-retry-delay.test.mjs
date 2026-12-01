import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * 任务创建失败后的重试，必须真的能重试。
 *
 * 这里锁的是一个真实崩溃：stagehand-native-client.mjs 从 node:timers/promises
 * 导入 setTimeout（等待型），却按回调风格写成 `setTimeout(resolve, 300)`。
 * 等待型的第一个参数是毫秒数，于是 delay 收到一个函数，每次重试都抛
 * ERR_INVALID_ARG_TYPE，把原始错误盖掉，调用方看到的是一个莫名其妙的类型错误，
 * 而不是"任务创建失败"。
 *
 * 这个缺陷只在"第一次创建失败、需要重试"时触发，正常路径完全看不到，
 * 所以它逃过了所有常规测试。这里直接对源码做静态断言。
 */

const source = await readFile(new URL('./stagehand-native-client.mjs', import.meta.url), 'utf8');

/** 去掉注释行，避免把"说明这个坑的文字"本身当成编码来匹配。 */
const codeLines = source
  .split(/\r?\n/)
  .filter(line => {
    const trimmed = line.trim();
    return !trimmed.startsWith('//') && !trimmed.startsWith('*') && !trimmed.startsWith('/*');
  })
  .join('\n');

test('模块从 node:timers/promises 导入等待型 setTimeout', () => {
  assert.match(codeLines, /import \{ setTimeout \} from 'node:timers\/promises'/);
});

test('不存在回调风格的 setTimeout(resolve, ms) 误用', () => {
  assert.doesNotMatch(
    codeLines,
    /setTimeout\(\s*resolve\s*,/,
    'node:timers/promises 的 setTimeout 不接受回调；delay 收到函数会抛 ERR_INVALID_ARG_TYPE',
  );
});

test('重试路径使用等待型调用并真正交出控制权', () => {
  const retry = /await setTimeout\(\s*(\d+)\s*\)/.exec(codeLines);
  assert.ok(retry, '重试应当 await setTimeout(ms)');
  assert.ok(Number(retry[1]) > 0, '重试等待时间必须为正');
});
