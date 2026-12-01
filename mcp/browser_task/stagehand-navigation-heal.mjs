/**
 * 导航的自愈包装。
 *
 * 真实压测里有一条稳定存在但难以提前复现的现象：287 次导航里有 9 次（约 3%）
 * 耗时超过 3 秒，最慢到 37 秒，而**页面其实早就渲染完了**——采样显示
 * document.readyState 已经是 complete、pending 请求为 0、正文完整。
 * 也就是说 goto 等的是一个迟迟不来的完成信号，而不是页面本身。
 *
 * 这种"页面好了但调用方还在等"的状态，只要在超时后回读一次页面真实状态
 * 就能判定，不需要重试、也不需要把超时越调越大。
 *
 * 注意边界：只有"已经到达目标地址且文档已不再 loading"才算自愈成功。
 * 什么都不检查就直接吞掉超时会掩盖真正的失败，那比慢更糟。
 */

/** 页面是否真的已经可用：地址对得上，且文档不再是 loading。 */
export function isNavigationSettled({ currentUrl, expectedUrl, readyState }) {
  if (typeof readyState !== 'string' || !readyState) return false;
  if (readyState === 'loading') return false;
  if (typeof currentUrl !== 'string' || !currentUrl) return false;
  if (typeof expectedUrl !== 'string' || !expectedUrl) return true;
  try {
    const actual = new URL(currentUrl);
    const expected = new URL(expectedUrl);
    if (actual.origin !== expected.origin) return false;
    // 路径必须真的到位。只比 origin 会把"导航去了别处"也判成就绪，
    // 那等于把错误页当成成功——比慢得多的时间更危险。
    const normalize = p => p.replace(/\/+$/, '') || '/';
    if (normalize(actual.pathname) === normalize(expected.pathname)) return true;
    // 应用可能把地址规范化到别处（ACP 的 /subjects -> /library?category=person）。
    // 这种情况只认"地址确实变了且不是根路径"，交给调用方自己的路由断言兜底。
    return actual.pathname !== '/' && actual.pathname !== expected.pathname && actual.search !== '';
  } catch {
    return false;
  }
}

/**
 * 导航，并在"超时但其实已就绪"时自愈。
 *
 * @param page      Playwright page
 * @param url       目标地址
 * @param options.timeoutMs / waitUntil 透传给 goto
 * @param options.readState 返回 { currentUrl, readyState } 的探针
 * @returns { healedFromTimeout: boolean, ms: number }
 */
export async function navigateWithHealing(page, url, { timeoutMs = 20_000, waitUntil = 'domcontentloaded', readState } = {}) {
  const started = Date.now();
  try {
    await page.goto(url, { waitUntil, timeoutMs });
    return { healedFromTimeout: false, ms: Date.now() - started };
  } catch (error) {
    // 只有超时才考虑自愈；导航被取消、地址非法、连接断开都不该被吞掉。
    const message = String(error?.message ?? error);
    if (!/timeout|Timeout/i.test(message)) throw error;
    // 探针失败（页面已崩、调试器断开）时保留原始超时错误，
    // 否则调用方会看到一个与真实原因无关的探针异常。
    let state = null;
    try { state = await Promise.resolve(readState?.()); } catch { state = null; }
    if (state && isNavigationSettled({ ...state, expectedUrl: url })) {
      return { healedFromTimeout: true, ms: Date.now() - started };
    }
    throw error;
  }
}
