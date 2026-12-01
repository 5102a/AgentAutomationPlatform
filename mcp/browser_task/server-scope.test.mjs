import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * maxTurns 必须声明在使用它的两个函数共同的父作用域里。
 *
 * 这里锁的是一个真实崩溃：maxTurns 在 stopTask 内部用 const 声明，
 * 却在 collectEvents 内部读取（"轮次耗尽"的分支）。一旦真的耗尽轮次，
 * 就会抛 ReferenceError: maxTurns is not defined。
 *
 * 更糟的是它被掩盖了：上层 catch 把所有异常统一报成
 * RECOVERY_STATE_UNAVAILABLE（"恢复日志打不开，请人工检查"），
 * 于是压测里看到的是一条指向完全无关方向的错误。
 * 现在两处都修了——这里锁作用域，error-fidelity 那条锁错误保真。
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

test('maxTurns 声明在 stopTask 与 collectEvents 的共同父作用域，而不是其中某个函数内部', () => {
  const decl = lines.findIndex(l => /^\s*let maxTurns = 0;/.test(l));
  assert.ok(decl >= 0, '应当存在 let maxTurns 的声明');
  assert.doesNotMatch(source, /\n\s{4,}const maxTurns = Math\.max\(/, '不应再有函数内部的 const maxTurns 遮蔽');
  // 声明必须在 stopTask 之前：stopTask 里要给它赋值
  const stopTask = lines.findIndex(l => /^\s*const stopTask = \(\) =>/.test(l));
  assert.ok(stopTask > 0 && decl < stopTask, 'maxTurns 必须声明在 stopTask 之外，否则 collectEvents 读不到');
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
