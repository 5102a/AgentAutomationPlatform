import assert from 'node:assert/strict';
import { test } from 'node:test';
import { navigateWithHealing } from './stagehand-navigation-heal.mjs';

/**
 * 卡住重发的正确性边界。
 *
 * 800 次压测里 6.75% 的导航慢到 10–53 秒，全部最终成功。既然慢的会成功，
 * 卡住太久就重发一条同地址导航，比干等强。
 *
 * 重发必须是**安全**的：导航到同一地址幂等，不能因此产生重复页面或副作用。
 * 更要紧的是不能乱发：页面已经到位时重发会让好好的页面重新加载一次。
 */

const READY = { currentUrl: 'http://x.test/a', readyState: 'complete', bodyTextLength: 500, hasMainContent: true };
const NOT_THERE = { currentUrl: 'http://x.test/old', readyState: 'complete', bodyTextLength: 500, hasMainContent: true };

/** goto 永远不返回，记录调用次数。配合较小的 timeoutMs 使用。 */
function stuckPage() {
  let calls = 0;
  return {
    // 模拟真实的 page.goto：它会抛超时，而不是永远挂着。
    // 若这里写成永不 resolve，测的就不是产品路径而是"底层卡死"这种极端情况。
    page: {
      goto: (url, { timeoutMs } = {}) => {
        calls += 1;
        return new Promise((_, reject) => {
          setTimeout(() => reject(new Error(`page.goto: Timeout ${timeoutMs}ms exceeded.`)), Math.min(timeoutMs ?? 800, 800));
        });
      },
    },
    calls: () => calls,
  };
}

test('页面迟迟不到目标地址时重发，且重发次数有上限', async () => {
  const { page, calls } = stuckPage();
  const t0 = Date.now();
  await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => NOT_THERE,
    resendAfterMs: 120,
    maxResends: 2,
    pollMs: 60,
    probeStartAfterMs: 60,
    settleAfterMs: 40,
    timeoutMs: 2500,
  }).catch(() => {});
  const ms = Date.now() - t0;
  assert.ok(calls() <= 3, `首发 + 最多 2 次重发 = 3 次，实际 ${calls()}`);
  assert.ok(calls() >= 2, '卡住时应至少重发一次，实际 ' + calls());
  assert.ok(ms < 2600, '不应超过 timeoutMs 太多，实际 ' + ms);
});

test('页面已经到位时不重发（避免好页面被重新加载）', async () => {
  const { page, calls } = stuckPage();
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => READY,
    resendAfterMs: 100,
    maxResends: 2,
    pollMs: 50,
    probeStartAfterMs: 50,
    settleAfterMs: 30,
  });
  assert.equal(result.healedFromTimeout, true, '应走自愈返回');
  assert.equal(calls(), 1, '页面已就绪就不该重发，实际发起 ' + calls() + ' 次');
  assert.equal(result.resends, 0);
});

test('resendAfterMs 为 0 时完全不重发', async () => {
  const { page, calls } = stuckPage();
  await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => NOT_THERE,
    resendAfterMs: 0,
    maxResends: 5,
    pollMs: 50,
    probeStartAfterMs: 50,
    settleAfterMs: 30,
    timeoutMs: 1200,
  }).catch(() => {});
  assert.equal(calls(), 1, '关掉重发时应只发一次，实际 ' + calls());
});

test('重发之后页面就绪，仍然正常返回并报告重发次数', async () => {
  let calls = 0;
  const page = {
    goto: () => {
      calls += 1;
      // 第一次永不返回；第二次立即成功
      if (calls === 1) return new Promise(() => {});
      return Promise.resolve();
    },
  };
  let reads = 0;
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    // 前几次读到的还是旧地址，之后到达
    readState: () => { reads += 1; return reads > 2 ? READY : NOT_THERE; },
    resendAfterMs: 100,
    maxResends: 2,
    pollMs: 50,
    probeStartAfterMs: 50,
    settleAfterMs: 30,
  });
  assert.equal(result.resends >= 1, true, '应记录到至少一次重发，实际 ' + result.resends);
});

test('重发不会掩盖真实超时：始终到不了就抛原始错误', async () => {
  const page = { goto: async () => { throw new Error('page.goto: Timeout 1500ms exceeded.'); } };
  await assert.rejects(
    () => navigateWithHealing(page, 'http://x.test/a', {
      readState: () => NOT_THERE,
      resendAfterMs: 100,
      maxResends: 1,
      pollMs: 50,
      probeStartAfterMs: 50,
      settleAfterMs: 30,
    }),
    /Timeout/,
  );
});
