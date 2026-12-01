import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * 宿主给每条命令的等待预算，必须比调用方愿意等的时间更长。
 *
 * 这是从一个真实的假超时反推出来的：调用方（Playwright 的 goto）允许 20 秒，
 * 而宿主对所有命令一律只等 12 秒。于是 /planning（19.5s）、/screenwriting（15.2s）、
 * /videos（24.9s）这些本来正在正常推进的导航，全都在 12 秒被宿主提前判死，
 * 报成 "The Stagehand extension did not respond."——看似是扩展不响应，
 * 实际是我们自己放弃了等待。
 *
 * 这里直接读源码里的超时表来锁约定；如果以后有人把导航预算调回 12 秒，
 * 这条测试会失败，而不是等到压测时才以"扩展不稳定"的形式暴露。
 */

const source = await readFile(new URL('./stagehand-native-host.mjs', import.meta.url), 'utf8');

/** 从源码里取出 commandTimeout 函数体并求值，避免测试复制一份逻辑。 */
function loadCommandTimeout() {
  const match = /const NAVIGATION_METHODS = new Set\(\[([\s\S]*?)\]\);([\s\S]*?)\nfunction extension\(/m.exec(source);
  assert.ok(match, '未能从源码中定位 commandTimeout 的超时表');
  const body = match[0].replace(/\nfunction extension\($/, '');
  // eslint-disable-next-line no-new-func
  return new Function(`${body}\nreturn commandTimeout;`)();
}

const commandTimeout = loadCommandTimeout();

test('导航命令的预算比调用方 20 秒的等待更长', () => {
  for (const method of ['Page.navigate', 'Page.reload', 'Page.navigateToHistoryEntry']) {
    const budget = commandTimeout({ method });
    assert.ok(budget > 20_000, `${method} 的预算 ${budget}ms 必须大于调用方的 20s，否则会出现假超时`);
  }
});

test('调用方显式要更长时间时，宿主永远不比它更早放弃', () => {
  const budget = commandTimeout({ method: 'Page.navigate', timeoutMs: 45_000 });
  assert.ok(budget > 45_000, `调用方要 45s，宿主却只等 ${budget}ms`);
});

test('截图仍然单独一档，且不比原来更短', () => {
  assert.ok(commandTimeout({ method: 'Page.captureScreenshot' }) >= 15_000);
});

test('普通命令维持原来的 12 秒，不会被顺带放宽', () => {
  assert.equal(commandTimeout({ method: 'Runtime.evaluate' }), 12_000);
  assert.equal(commandTimeout({}), 12_000);
});

test('调用方传了非法 timeoutMs 不会把预算算低', () => {
  for (const value of [0, -1, Number.NaN, Number.POSITIVE_INFINITY, 'abc', undefined, null]) {
    const budget = commandTimeout({ method: 'Page.navigate', timeoutMs: value });
    assert.ok(budget > 20_000, `timeoutMs=${String(value)} 时预算退化成 ${budget}ms`);
  }
});

test('非命令类操作仍然固定 12 秒（open/close 等不受导航预算影响）', () => {
  const match = /const timeoutMs = op === 'command' \? commandTimeout\(args\) : ([\d_]+);/.exec(source);
  assert.ok(match, '未能定位 extension() 里的超时分派');
  assert.equal(Number(match[1].replaceAll('_', '')), 12_000);
});
