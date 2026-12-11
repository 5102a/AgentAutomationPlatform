import assert from 'node:assert/strict';
import { test } from 'node:test';
import { navigateWithHealing } from './stagehand-navigation-heal.mjs';

/**
 * 探针退避的效果验证。
 *
 * 背景：480 次导航的压测比预期慢 4 倍以上。原因是 CDP 拥塞时 goto 变慢，
 * 而固定 1 秒间隔的探针本身也走同一条 CDP——越卡越敲，互相拖累。
 *
 * 这些测试用可控的慢速 goto 复现"拥塞"，断言：
 *   1. 探针次数随等待时长增长呈对数级，而不是线性；
 *   2. 页面一开始就就绪时，首轮探针立刻命中，不被退避拖慢；
 *   3. 退避不会让"稍后就绪"的页面错过自愈。
 */

/** 造一个可控的 page：goto 等待 gotoMs，探针记录调用次数。 */
function makePage({ gotoMs = 0, readyAtMs = 0, failGoto = false } = {}) {
  const start = Date.now();
  let probes = 0;
  const page = {
    goto: async () => {
      await new Promise(r => setTimeout(r, gotoMs));
      if (failGoto) throw new Error('page.goto: Timeout 20000ms exceeded.');
    },
  };
  const readState = () => {
    probes += 1;
    const elapsed = Date.now() - start;
    return elapsed >= readyAtMs
      ? { currentUrl: 'http://x.test/a', readyState: 'complete', bodyTextLength: 500, hasMainContent: true }
      : { currentUrl: 'http://x.test/a', readyState: 'loading', bodyTextLength: 0, hasMainContent: false };
  };
  return { page, readState, probeCount: () => probes };
}

test('页面一开始就就绪：normal 情况下 goto 自己返回，不进探针循环', async () => {
  // probeStartAfterMs 之前根本不探测：正常导航（几百毫秒）根本轮不到探针循环。
  // 允许 1 次：goto 成功后必须读一次状态确认没落在浏览器错误页，这是正确性检查，不是探针轮询。
  const { page, readState, probeCount } = makePage({ gotoMs: 300, readyAtMs: 0 });
  const result = await navigateWithHealing(page, 'http://x.test/a', { readState, settleAfterMs: 100 });
  assert.equal(result.healedFromTimeout, false, 'goto 自己返回时不应记作自愈');
  assert.equal(probeCount(), 1, '正常导航只该有错误页检查那一次读取，实际 ' + probeCount());
});

test('goto 卡住后才开始探测，且第一次探测就能自愈', async () => {
  const { page, readState, probeCount } = makePage({ gotoMs: 5000, readyAtMs: 0 });
  const t0 = Date.now();
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    readState, settleAfterMs: 100, probeStartAfterMs: 500, pollMs: 200,
  });
  const ms = Date.now() - t0;
  assert.equal(result.healedFromTimeout, true);
  // 卡住 5 秒，探针从 0.5 秒开始；不应等到 goto 自己的 5 秒
  assert.ok(ms < 4000, `应在 goto 完成前自愈，实际 ${ms}ms`);
  assert.ok(probeCount() <= 6, '探针数应很少，实际 ' + probeCount());
});

test('长时间卡住时探针次数呈对数增长，不是每 pollMs 一次', async () => {
  // goto 卡 6 秒；若按固定 1 秒探针，会有 6 次以上探针。
  // 退避后应明显更少（1,2,4 秒的间隔 → 约 3-4 次）。
  const { page, readState, probeCount } = makePage({ gotoMs: 6000, readyAtMs: Infinity });
  await navigateWithHealing(page, 'http://x.test/a', { readState, pollMs: 1000, pollMaxMs: 4000 })
    .catch(() => {});
  const probes = probeCount();
  assert.ok(probes <= 5, `6 秒卡顿应只探测约 3-4 次（退避），实际 ${probes} 次`);
  assert.ok(probes >= 2, '至少应该探测两次');
});

test('探针间隔单调不减，且不超过 pollMaxMs', async () => {
  const gapsAll = [];
  let last = Date.now();
  const start = Date.now();
  const page = { goto: async () => { await new Promise(r => setTimeout(r, 8000)); } };
  const readState = () => {
    const now = Date.now();
    gapsAll.push(now - last);
    last = now;
    return { currentUrl: 'http://x.test/a', readyState: 'loading' };
  };
  await navigateWithHealing(page, 'http://x.test/a', { readState, pollMs: 200, pollMaxMs: 1000 })
    .catch(() => {});
  assert.ok(gapsAll.length >= 3, '应有多次探测，实际 ' + gapsAll.length);
  // 第一轮是 setImmediate，间隔接近 0，从第二轮起才进入退避
  const backoffGaps = gapsAll.slice(1);
  for (let i = 1; i < backoffGaps.length; i += 1) {
    assert.ok(backoffGaps[i] >= backoffGaps[i - 1] * 0.8, `间隔应不减：${backoffGaps.join(',')}`);
  }
  assert.ok(Math.min(...backoffGaps) >= 150, '退避间隔应至少接近 pollMs：' + backoffGaps.join(','));
  assert.ok(Date.now() - start < 9000, '不应超过 goto 自身时长太多');
});

test('页面稍后才就绪时，退避不会让它错过自愈', async () => {
  const { page, readState } = makePage({ gotoMs: 5000, readyAtMs: 1500 });
  const result = await navigateWithHealing(page, 'http://x.test/a', { readState, settleAfterMs: 300 });
  assert.equal(result.healedFromTimeout, true, '1.5 秒后就绪的页面必须能被探到');
});

test('退避不会改变失败语义：一直没就绪仍然抛出原始超时', async () => {
  const { page, readState } = makePage({ gotoMs: 800, readyAtMs: Infinity, failGoto: true });
  await assert.rejects(
    () => navigateWithHealing(page, 'http://x.test/a', { readState }),
    /Timeout/,
  );
});

test('探针单次调用有上限，不会撞满宿主那条 12 秒超时', async () => {
  // 压测里有一批导航恰好卡在 15.8 秒 = 12s 宿主超时 + 重试。
  // 探针是"看一眼状态"，本可以在几秒内放弃并重试。
  const { evaluateWhenReady } = await import('./stagehand-navigation-heal.mjs');
  const t0 = Date.now();
  await assert.rejects(
    () => evaluateWhenReady(() => new Promise(() => {}), { retries: 4, delayMs: 50, timeoutMs: 300 }),
    /probe timed out/,
  );
  const ms = Date.now() - t0;
  assert.ok(ms < 2000, `探针应在两秒内放弃，实际 ${ms}ms`);
});
