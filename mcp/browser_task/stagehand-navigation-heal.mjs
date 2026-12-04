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

/**
 * 标准探针：读取判断"导航是否真的就绪"所需的全部状态。
 *
 * 之前三处调用各写一遍 `({ currentUrl: location.href, readyState: document.readyState })`，
 * 于是谁也没带正文长度——SPA 在 pushState 之后、组件渲染之前的空窗里，
 * 地址已经对了但 DOM 还是旧路由，会被误判成就绪。
 *
 * hasMainContent 的判定要足够宽松：ACP 的空列表页确实只有几句提示语，
 * 把门槛定高会让空状态页永远等不到"就绪"。这里只排除"几乎没有任何可见内容"。
 */
export const STANDARD_PROBE = `(() => {
  const text = document.body ? document.body.innerText : '';
  const h1 = document.querySelector('h1, [role="heading"][aria-level="1"]');
  const main = document.querySelector('main, [role="main"]');
  return {
    currentUrl: location.href,
    readyState: document.readyState,
    bodyTextLength: text ? text.trim().length : 0,
    hasMainContent: Boolean(h1) || Boolean(main),
  };
})()`;

/**
 * 判断一个错误是不是"执行上下文还没准备好"。
 *
 * 真实诊断（scripts/nav-timing-probe.mjs）里最刺眼的一条：
 *   evaluate#1 FAILED: main world not ready for frame 46FD...
 * 三次 evaluate 各花了整整 1000ms —— 它们不是"慢"，而是等满了超时才报错。
 *
 * 这是导航刚发生时 CDP 的典型状态：新文档的执行上下文还在建立。
 * 它几乎立刻就会消失，属于"暂时性"，但所有调用方都把它当成永久失败，
 * 于是每个探针白等 1 秒、渲染判定白等最多 12 秒。
 *
 * 相关文案在不同 Chrome 版本里不完全一致，这里一并认：
 *   - main world not ready for frame
 *   - Execution context was destroyed
 *   - Cannot find context with specified id
 *   - No frame for given id / frame was detached
 */
export function isContextNotReadyError(error) {
  const message = String(error?.message ?? error ?? '');
  return /main world not ready|execution context was destroyed|cannot find context with specified id|no frame for given id|frame (?:was )?detached|Cannot find default execution context/i.test(message);
}

/**
 * 求值，并把"上下文未就绪"当成可快速重试的暂时状态。
 *
 * 与"重试到成功"的区别：只有识别得出的暂时性错误才重试，其它错误立刻抛出。
 * 把真正的失败也重试会掩盖问题，那比慢更糟。
 *
 * 另有一道单次调用的时间上限：探针是"看一眼状态"，不该和真正的操作共用
 * 那条 12 秒的宿主超时。压测里有一批导航恰好卡在 15.8 秒（12s 超时 + 重试），
 * 就是探针自己撞上了长超时——它本可以在 3 秒内放弃并重试。
 *
 * @param evaluate  () => page.evaluate(expr)
 * @param retries   最多重试次数（不含首次）
 * @param delayMs   每次重试前的等待；上下文通常几十毫秒内就好
 * @param timeoutMs 单次调用的上限；0 表示不额外限制
 */
export async function evaluateWhenReady(evaluate, { retries = 4, delayMs = 120, timeoutMs = 3000 } = {}) {
  let lastError = null;
  let timeouts = 0;
  for (let attempt = 0; attempt <= retries; attempt += 1) {
    try {
      if (!timeoutMs) return await evaluate();
      return await Promise.race([
        evaluate(),
        new Promise((_, reject) => {
          const timer = setTimeout(() => reject(Object.assign(new Error('probe timed out'), { probeTimeout: true })), timeoutMs);
          timer.unref?.();
        }),
      ]);
    } catch (error) {
      lastError = error;
      if (error?.probeTimeout) {
        // 超时只再试一次：页面真的卡死时，反复等 3 秒只会让调用方白等更久。
        timeouts += 1;
        if (timeouts >= 2) throw error;
        await new Promise(r => setTimeout(r, delayMs));
        continue;
      }
      if (!isContextNotReadyError(error)) throw error;
      if (attempt < retries) await new Promise(r => setTimeout(r, delayMs * (attempt + 1)));
    }
  }
  throw lastError;
}

/** 页面是否真的已经可用：地址对得上，且文档不再是 loading。 */
export function isNavigationSettled({ currentUrl, expectedUrl, readyState, bodyTextLength, hasMainContent }) {
  if (typeof readyState !== 'string' || !readyState) return false;
  if (readyState === 'loading') return false;
  if (typeof currentUrl !== 'string' || !currentUrl) return false;
  // 浏览器错误页是一个"加载成功"的文档，但目标根本没到达。
  // 不排除它，导航到不可达地址会返回成功，调用方以为页面已经到了。
  if (/^chrome-error:/i.test(currentUrl)) return false;
  if (/^about:(?!blank)/i.test(currentUrl)) return false;
  /**
   * 地址对了还不够：SPA 在 pushState 之后、组件真正渲染之前，
   * location.href 已经是新地址，但 DOM 还是上一个路由的内容。
   * 只比 URL 就把这段"空窗"判成就绪，调用方会在一个还没渲染的页面上操作。
   *
   * 这两个可选项由调用方的探针提供；老探针不提供时保持原有语义（只看地址与 readyState），
   * 避免因为升级探针而破坏已有调用。
   */
  if (Number.isFinite(bodyTextLength) && bodyTextLength < 40 && hasMainContent === false) return false;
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
export async function navigateWithHealing(page, url, {
  timeoutMs = 35_000,
  waitUntil = 'domcontentloaded',
  readState,
  pollMs = 1000,
  pollMaxMs = 4000,
  settleAfterMs = 1200,
  /**
   * 导航刚发出的这段空窗里探针必然失败且要付满额超时，等过去再开始探测。
   *
   * 默认取 pollMs 的 1.5 倍而不是硬编码：调用方把节奏调快（测试、或本来就知道
   * 页面很轻的场景）时，探测起点应当跟着前移，否则"调快了探针节奏"根本不起作用。
   * 下限 500ms：再短就会撞进导航的空窗里，每条探针白付一次超时。
   */
  probeStartAfterMs = Math.max(500, Math.round(pollMs * 1.5)),
  // 卡住多久后允许重发一条同地址导航。默认 0（关闭）——实测重发反而让慢的比例
  // 从 6.75% 涨到 9.5%，因为慢在 CDP 通道本身，重发只是再排一次队。
  resendAfterMs = 0,
  maxResends = 2,
} = {}) {
  const started = Date.now();

  const healOrThrow = async error => {
    const message = String(error?.message ?? error);
    // 只有超时才考虑自愈；导航被取消、地址非法、连接断开都不该被吞掉。
    if (!/timeout|Timeout/i.test(message)) throw error;
    // 探针失败（页面已崩、调试器断开）时保留原始超时错误，
    // 否则调用方会看到一个与真实原因无关的探针异常。
    let state = null;
    try { state = await Promise.resolve(readState?.()); } catch { state = null; }
    if (state && isNavigationSettled({ ...state, expectedUrl: url })) return true;
    throw error;
  };

  if (typeof readState !== 'function') {
    try {
      await page.goto(url, { waitUntil, timeoutMs });
      return { healedFromTimeout: false, ms: Date.now() - started };
    } catch (error) {
      if (await healOrThrow(error)) return { healedFromTimeout: true, ms: Date.now() - started };
      throw error;
    }
  }

  /**
   * goto 报告成功但落在浏览器错误页时，必须当成失败。
   *
   * 红方对抗发现的真实问题：导航到不可达端口，goto 在 91ms 就"成功"返回，
   * 实际地址是 chrome-error://chromewebdata/。调用方以为到了目标页，
   * 后续所有操作都落在一个错误页上，且不会有任何报错指向真正原因。
   */
  const assertNotErrorPage = async () => {
    const state = await Promise.resolve(readState()).catch(() => null);
    if (state && /^chrome-error:/i.test(String(state.currentUrl ?? ''))) {
      throw new Error(`NAVIGATION_FAILED: ${url} did not load (the browser shows its error page). Check the address and that the service is running.`);
    }
    return state;
  };

  // 有探针时"边导航边轮询"。
  //
  // 真实压测里约 1-5% 的导航，页面在 1 秒内就已 complete、pending 请求为 0、
  // 正文完整，但 goto 仍会拖到 20-40 秒才返回。等它自己超时再补救意味着
  // 调用方白等全程；这里改成一旦探针确认"地址到位且文档不再 loading"，
  // 就立刻判定完成并返回，把那段无意义的等待直接砍掉。
  //
  // settleAfterMs 是必要的：页面在跳转过程中也会短暂出现 complete，
  // 立刻判定会把"还没被替换掉的旧文档"当成新页面。要求就绪状态
  // 连续保持一小段时间才认定。
  let done = false;
  let gotoPromise = page.goto(url, { waitUntil, timeoutMs })
    .then(() => 'ok', error => ({ error }))
    .finally(() => { done = true; });

  /**
   * 长时间卡住时重发导航。
   *
   * 800 次压测里 6.75% 的导航会慢到 10–53 秒，且这些慢的**全部最终成功**。
   * 排除过 Service Worker 冷启动（空闲 45s 后命令仍只要 8ms）、CPU 争用
   * （32 核只用 3%）、特定路由、路由顺序、前后台标签——都不成立，
   * 而短时间测试（64 次）一次都复现不出来。
   *
   * 既然慢的导航最终会成功，能做的就是别干等：卡住太久就重发一条同地址导航。
   * 重发是安全的——导航到同一地址是幂等的，即使原命令随后也到达，
   * 结果一致，不会产生两个页面或重复副作用。
   *
   * 只在"页面还没到目标地址"时才重发；探针已经确认到位的情况走自愈路径。
   */
  /**
   * 长时间卡住时重发导航——**默认关闭**。
   *
   * 实测数据否定了这个思路：开着重发跑 42 次，慢（>5s）4 次 = 9.5%；
   * 不开的 800 次压测，慢（>10s）54 次 = 6.75%。重发反而更差。
   *
   * 原因是慢在 CDP 的 Page.navigate 层，重发只是再排一次队、再等一次，
   * 并不会让已经拥塞的通道变快；而多出来的那次导航本身也要花时间。
   *
   * 保留这段代码而不是删掉，是因为它对"命令丢了"这类故障仍然是对的——
   * 只是当前观察到的慢不是这一类。需要时把 resendAfterMs 设成正数即可启用。
   */
  let resends = 0;
  let lastResendAt = started;
  const maybeResend = currentState => {
    if (resends >= maxResends) return false;
    // resendAfterMs <= 0 表示关闭重发，而不是"立刻无条件重发"
    if (!(resendAfterMs > 0)) return false;
    const elapsed = Date.now() - started;
    if (elapsed < resendAfterMs) return false;
    if (Date.now() - lastResendAt < resendAfterMs) return false;
    // 地址已经到位就不要重发：那会让已经好的页面重新加载一次
    if (currentState && isNavigationSettled({ ...currentState, expectedUrl: url })) return false;
    resends += 1;
    lastResendAt = Date.now();
    done = false;
    gotoPromise = page.goto(url, { waitUntil, timeoutMs })
      .then(() => 'ok', error => ({ error }))
      .finally(() => { done = true; });
    return true;
  };

  let settledSince = null;
  let firstProbe = true;
  let attempt = 0;
  let lastSignature = null;
  while (!done) {
    // 首轮探针不等待：很多"卡住的导航"在 goto 发出后几十毫秒内页面就已经就绪，
    // 先等满一个 pollMs 才开始检查，等于把最短的自愈路径也拖成 1 秒。
    // 用 setImmediate 让出一次事件循环：goto 若立即失败（地址非法、连接断开），
    // 应先落到 done=true，而不是被探针抢在前面去读一个根本不存在的页面。
    if (firstProbe) {
      await new Promise(resolve => setImmediate(resolve));
    } else {
      /**
       * 探针间隔按指数退避，上限 pollMaxMs。
       *
       * 这里踩过一个真实的坑：遍历 480 次导航时，整个压测比预期慢了 4 倍以上，
       * 原因是——CDP 拥塞时 goto 变慢，而固定 pollMs 的探针本身也要走同一条 CDP，
       * 等于"越卡越敲"。探针请求与正在等待的导航排队互相拖累，
       * 把一个 1 秒的等待滚成几十秒。
       *
       * 退避的含义很直接：页面若真的卡住了，早 300ms 发现也没有价值；
       * 而页面正常时，首轮探针（无等待）就已经命中。
       */
      const wait = Math.min(pollMs * 2 ** Math.min(attempt, 4), pollMaxMs);
      let timer;
      try {
        await Promise.race([gotoPromise, new Promise(resolve => {
          timer = setTimeout(resolve, wait);
        })]);
      } finally {
        clearTimeout(timer);
      }
      attempt += 1;
    }
    firstProbe = false;
    if (done) break;
    /**
     * 导航刚发出时不探针。
     *
     * 实测（scripts/nav-timing-probe.mjs）：任务标签页是 about:blank 时
     * evaluate 会以 "main world not ready" 永久失败——不是等几十毫秒就好，
     * 而是根本没有可求值的主世界，每条探针白等满 1 秒超时。
     * 而 goto 之后同一条 evaluate 只要 11ms。
     *
     * 结论：only-after-navigation-start。goto 发出后的头一小段时间里，
     * 页面处于"旧文档已卸载、新文档还没建立"的空窗，此时探针不但读不到东西，
     * 还要付满额超时。干脆等过这段空窗再开始探测。
     */
    const elapsed = Date.now() - started;
    /**
     * 硬性总超时。
     *
     * 重发会重置 done，于是"goto 自己抛超时"这条退出路径被抵消了——
     * 如果底层 goto 一直不返回（不是抛超时，而是真的挂住），循环永不结束。
     * 加一条与重发无关的总时限，保证任何情况下都能收敛。
     */
    if (elapsed > timeoutMs + Math.max(0, resendAfterMs) * maxResends + 5000) {
      const finalState = await evaluateWhenReady(readState, { retries: 1, delayMs: 80, timeoutMs: 2000 }).catch(() => null);
      if (finalState && isNavigationSettled({ ...finalState, expectedUrl: url })) {
        void gotoPromise;
        return { healedFromTimeout: true, resends, ms: Date.now() - started };
      }
      throw new Error(`NAVIGATION_TIMEOUT: ${url} did not settle within ${elapsed}ms (resends=${resends}).`);
    }
    if (elapsed < probeStartAfterMs) continue;
    const state = await evaluateWhenReady(readState, { retries: 2, delayMs: 100 }).catch(() => null);
    // 卡住太久且页面还没到目标地址：重发一条，别继续干等。
    if (maybeResend(state)) continue;
    /**
     * 状态有任何推进就重置退避。
     *
     * 退避只该用于"页面毫无变化"的僵局；一旦文档状态在往前走（loading→interactive），
     * 说明渲染进程是活的，此时继续退避只会让自愈变慢——测过的反面例子是：
     * 页面 1.5 秒就绪，但退避已涨到 4 秒，结果要等到第 4 秒才探测到。
     */
    const signature = state ? `${state.readyState}|${state.bodyTextLength ?? ''}` : 'null';
    if (signature !== lastSignature) {
      lastSignature = signature;
      attempt = 0;
    }
    if (!state || !isNavigationSettled({ ...state, expectedUrl: url })) {
      settledSince = null;
      // 探针本身失败（页面崩、调试器断）也算一次失败，退避继续增长
      if (!state) attempt += 1;
      continue;
    }
    settledSince ??= Date.now();
    if (Date.now() - settledSince >= settleAfterMs) {
      // 页面确实就绪了：不再等原始超时。goto 继续在后台跑完即可，
      // 它可能稍后抛超时，但那已经不影响我们，吞掉即可。
      void gotoPromise;
      return { healedFromTimeout: true, resends, ms: Date.now() - started };
    }
  }

  const outcome = await gotoPromise;
  if (outcome === 'ok') {
    // goto 说成功还不够：错误页也是"加载成功"的文档。
    await assertNotErrorPage();
    // 这里永远不算自愈：goto 自己返回了，探针只是恰好也看到了就绪状态。
    // 把"我探测到就绪"当成自愈会让绝大多数正常导航被统计成 heals，
    // 指标失去意义——自愈的定义是"goto 没按时返回，但页面其实好了"。
    return { healedFromTimeout: false, resends, ms: Date.now() - started };
  }
  if (await healOrThrow(outcome.error)) return { healedFromTimeout: true, resends, ms: Date.now() - started };
  throw outcome.error;
}
