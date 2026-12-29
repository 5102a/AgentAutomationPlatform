import assert from 'node:assert/strict';
import { test } from 'node:test';
import { isNavigationSettled, navigateWithHealing } from './stagehand-navigation-heal.mjs';

/**
 * 导航超时自愈的边界。
 *
 * 这条能力的价值在于"页面其实好了、只是完成信号没来"时不误报失败；
 * 风险在于把真正的失败也吞掉。下面两个方向都要锁住。
 */

test('文档仍在 loading 时不算就绪', () => {
  assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/a', expectedUrl: 'http://x.test/a', readyState: 'loading' }), false);
});

test('同源但路径不同、且没有规范化迹象时不算就绪', () => {
  // 导航到了错误页面却被判成就绪，比慢更危险
  assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/other', expectedUrl: 'http://x.test/a', readyState: 'complete' }), false);
});

test('同源同路径即可就绪', () => {
  assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/a', expectedUrl: 'http://x.test/a', readyState: 'complete' }), true);
});

test('同源的规范化地址（带查询串）可以接受', () => {
  // ACP 的 /subjects 会把自己改写成 /library?category=person
  assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/library?category=person', expectedUrl: 'http://x.test/subjects', readyState: 'complete' }), true);
});

test('规范化不允许退化成站点根路径', () => {
  assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/', expectedUrl: 'http://x.test/a', readyState: 'complete' }), false);
});

test('readyState 缺失或非法时保守判定为未就绪', () => {
  for (const value of [undefined, null, 0, {}, '']) {
    assert.equal(isNavigationSettled({ currentUrl: 'http://x.test/a', expectedUrl: 'http://x.test/a', readyState: value }), false);
  }
});

test('SPA 空窗：地址已变但 DOM 还没渲染，不算就绪', () => {
  // pushState 之后、组件渲染之前：href 已经是新路由，正文还是空的。
  // 只比 URL 会把这个瞬间判成就绪，调用方随后在一个空页面上操作。
  assert.equal(
    isNavigationSettled({
      currentUrl: 'http://x.test/tasks',
      expectedUrl: 'http://x.test/tasks',
      readyState: 'complete',
      bodyTextLength: 0,
      hasMainContent: false,
    }),
    false,
    '空 DOM 不算就绪',
  );
});

test('正文短但有主内容骨架时算就绪（空列表页是正常状态）', () => {
  // ACP 的空状态页只有一句提示语，不能因为文本短就一直等。
  assert.equal(
    isNavigationSettled({
      currentUrl: 'http://x.test/tasks',
      expectedUrl: 'http://x.test/tasks',
      readyState: 'complete',
      bodyTextLength: 12,
      hasMainContent: true,
    }),
    true,
  );
});

test('正文足够长时即使没有 h1/main 也算就绪', () => {
  assert.equal(
    isNavigationSettled({
      currentUrl: 'http://x.test/tasks',
      expectedUrl: 'http://x.test/tasks',
      readyState: 'complete',
      bodyTextLength: 200,
      hasMainContent: false,
    }),
    true,
  );
});

test('不提供正文长度时保持原有语义（只看地址与 readyState）', () => {
  // 老调用方不传新字段不能被判成未就绪，否则升级会让他们全部超时。
  assert.equal(
    isNavigationSettled({ currentUrl: 'http://x.test/a', expectedUrl: 'http://x.test/a', readyState: 'complete' }),
    true,
  );
});

test('正常导航不触发自愈', async () => {
  const page = { goto: async () => {} };
  const result = await navigateWithHealing(page, 'http://x.test/a', { readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'complete' }) });
  assert.equal(result.healedFromTimeout, false);
});

test('导航在轮询间隔内完成时立即返回', async () => {
  const url = 'https://example.test/complete';
  const page = { goto: () => new Promise(resolve => setTimeout(resolve, 30)) };
  const result = await navigateWithHealing(page, url, {
    readState: () => ({ currentUrl: url, readyState: 'complete' }),
  });
  assert.equal(result.healedFromTimeout, false);
  assert.ok(result.ms < 500, `导航完成后不应继续等轮询，实际 ${result.ms}ms`);
});

test('慢一点但自己返回的导航也不算自愈', async () => {
  // 语义边界：自愈的定义是"goto 没按时返回，但页面其实已经好了"。
  // 只要 goto 自己成功返回，哪怕中途探针看到过就绪，也不是自愈。
  // 否则统计里绝大多数正常导航都会被算成 heal，指标完全失去意义。
  const page = { goto: async () => { await new Promise(r => setTimeout(r, 30)); } };
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'complete' }),
  });
  assert.equal(result.healedFromTimeout, false, 'goto 自己返回时不应记作自愈');
});

test('超时但页面已就绪时自愈成功', async () => {
  const page = { goto: async () => { throw new Error('page.goto: Timeout 20000ms exceeded.'); } };
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'complete' }),
  });
  assert.equal(result.healedFromTimeout, true);
});

test('超时且页面确实没就绪时，错误必须原样抛出', async () => {
  const page = { goto: async () => { throw new Error('page.goto: Timeout 20000ms exceeded.'); } };
  await assert.rejects(
    () => navigateWithHealing(page, 'http://x.test/a', { readState: () => ({ currentUrl: 'http://x.test/other', readyState: 'complete' }) }),
    /Timeout/,
  );
});

test('非超时错误绝不走自愈（连接断开、地址非法会立刻失败）', async () => {
  for (const message of ['Target closed', 'Cannot navigate to invalid URL', 'net::ERR_CONNECTION_REFUSED']) {
    const page = { goto: async () => { throw new Error(message); } };
    let probed = false;
    await assert.rejects(
      () => navigateWithHealing(page, 'http://x.test/a', { readState: () => { probed = true; return { currentUrl: 'http://x.test/a', readyState: 'complete' }; } }),
      new RegExp(message.slice(0, 12)),
    );
    assert.equal(probed, false, '非超时错误不应再去探测页面');
  }
});

test('探针本身抛错时，仍按原始超时错误失败', async () => {
  const page = { goto: async () => { throw new Error('Timeout 20000ms exceeded'); } };
  await assert.rejects(
    () => navigateWithHealing(page, 'http://x.test/a', { readState: () => { throw new Error('probe exploded'); } }),
    /Timeout/,
  );
});

// ---- 边导航边轮询 ----

test('页面先就绪时立即返回，不等 goto 自己的超时', async () => {
  // goto 要「挂」很久才返回，但页面其实很快就好了。
  // 探针从 probeStartAfterMs 之后才开始；把它调小以验证自愈本身有效。
  const page = { goto: () => new Promise(() => {}) };
  const started = Date.now();
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    pollMs: 20,
    settleAfterMs: 40,
    probeStartAfterMs: 100,
    readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'complete' }),
  });
  const elapsed = Date.now() - started;
  assert.equal(result.healedFromTimeout, true);
  assert.ok(elapsed < 1500, `应当立即返回，实际等了 ${elapsed}ms`);
});

test('页面一直没就绪时不提前返回，等 goto 自己结束', async () => {
  const page = { goto: async () => { await new Promise(r => setTimeout(r, 120)); } };
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    pollMs: 20,
    settleAfterMs: 40,
    readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'loading' }),
  });
  assert.equal(result.healedFromTimeout, false);
});

test('就绪状态必须连续保持一段时间，短暂 complete 不算', async () => {
  // 前两次探测就绪、之后掉回 loading：模拟跳转中的旧文档
  let calls = 0;
  const page = { goto: async () => { await new Promise(r => setTimeout(r, 200)); } };
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    pollMs: 20,
    settleAfterMs: 120,
    readState: () => {
      calls += 1;
      const readyState = calls <= 2 ? 'complete' : 'loading';
      return { currentUrl: 'http://x.test/a', readyState };
    },
  });
  assert.equal(result.healedFromTimeout, false, '短暂 complete 不应被判为已就绪');
});

// ---- 浏览器错误页 ----

test('落在 chrome-error 页不算就绪', () => {
  assert.equal(isNavigationSettled({
    currentUrl: 'chrome-error://chromewebdata/',
    expectedUrl: 'http://127.0.0.1:59999/',
    readyState: 'complete',
  }), false);
});

test('落在 about:blank 以外的 about 页不算就绪', () => {
  assert.equal(isNavigationSettled({
    currentUrl: 'about:blank',
    expectedUrl: 'http://x.test/a',
    readyState: 'complete',
  }), false, 'about:blank 不是目标地址');
});

test('goto 成功但落在错误页时，必须抛 NAVIGATION_FAILED', async () => {
  // 红方对抗抓到的真实问题：导航到不可达端口，goto 在 91ms
  // 就"成功"返回，实际地址是 chrome-error://chromewebdata/
  const page = { goto: async () => {} };
  await assert.rejects(
    () => navigateWithHealing(page, 'http://127.0.0.1:59999/', {
      readState: () => ({ currentUrl: 'chrome-error://chromewebdata/', readyState: 'complete' }),
    }),
    /NAVIGATION_FAILED/,
  );
});

test('goto 成功且落在正确页面时正常返回', async () => {
  const page = { goto: async () => {} };
  const result = await navigateWithHealing(page, 'http://x.test/a', {
    readState: () => ({ currentUrl: 'http://x.test/a', readyState: 'complete' }),
  });
  assert.equal(result.healedFromTimeout, false);
});

test('硬性总超时边界触发前若页面已就绪，最终探针应自愈而非误报 NAVIGATION_TIMEOUT', async () => {
  const page = { goto: () => new Promise(() => {}) };
  let calls = 0;
  const result = await navigateWithHealing(page, 'http://x.test/slow', {
    timeoutMs: 1,
    pollMs: 20,
    pollMaxMs: 20,
    probeStartAfterMs: 6000,
    readState: () => {
      calls += 1;
      return { currentUrl: 'http://x.test/slow', readyState: 'complete', bodyTextLength: 120, hasMainContent: true };
    },
  });
  assert.equal(result.healedFromTimeout, true);
  assert.equal(calls, 1);
});

test('timed out requires fresh evidence for the requested query and fragment', async () => {
  const url = 'https://example.test/items?q=new#results';
  const error = new Error('waitForMainLoadState timed out');
  const page = { goto: async () => { throw error; } };
  const navigate = currentUrl => navigateWithHealing(page, url, {
    readState: () => ({ currentUrl, readyState: 'complete', bodyTextLength: 100 }),
  });
  assert.equal((await navigate(url)).healedFromTimeout, true);
  for (const stale of [url.replace('new', 'old'), url.replace('results', 'login'), 'chrome-error://chromewebdata/']) {
    await assert.rejects(navigate(stale), error);
  }
});
