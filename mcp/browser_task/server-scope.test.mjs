import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * maxTurns 必须声明在 runBrowserTask 顶层作用域，保证 try/catch 两侧均可读取。
 */

const source = await readFile(new URL('./server.mjs', import.meta.url), 'utf8');

/** 粗略计算某一行之前的花括号净深度。 */
function depthAt(lines, index) {
  let depth = 0;
  for (let i = 0; i < index; i += 1) {
    for (const ch of lines[i]) {
      if (ch === '{') depth += 1;
      if (ch === '}') depth -= 1;
    }
  }
  return depth;
}

const lines = source.split('\n');

test('maxTurns 声明在 runBrowserTask 的 try/catch 共同父作用域，而不是其中某个块内部', () => {
  const decl = lines.findIndex(l => /^\s*let maxTurns = 0;/.test(l));
  assert.ok(decl >= 0, '应当存在 let maxTurns 的声明');
  assert.doesNotMatch(source, /\n\s{4,}const maxTurns = Math\.max\(/, '不应再有函数内部的 const maxTurns 遮蔽');
  const stopTask = lines.findIndex(l => /^\s*const stopTask = \(\) =>/.test(l));
  assert.ok(stopTask > 0 && decl < stopTask, 'maxTurns 必须声明在 stopTask 之外');
});

test('赋值处与读取处都在声明之后', () => {
  const decl = source.indexOf('let maxTurns = 0;');
  const assign = source.indexOf('maxTurns = Math.max(');
  const read = source.indexOf('${maxTurns}');
  assert.ok(decl > 0 && assign > decl, '赋值必须在声明之后');
  assert.ok(read > decl, '读取必须在声明之后');
});

test('读取处的块深度不浅于声明处', () => {
  const decl = lines.findIndex(l => /^\s*let maxTurns = 0;/.test(l));
  const read = lines.findIndex(l => /\$\{maxTurns\}/.test(l));
  assert.ok(read > decl);
  // 声明在顶层(0)，读取可以在更深的块里；反过来才是错误
  assert.ok(depthAt(lines, read) >= depthAt(lines, decl), '读取位置不能比声明位置更外层');
});
