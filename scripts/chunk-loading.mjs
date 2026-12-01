/**
 * /music 与 /tasks 的模块加载耗时。
 *
 * 旧数据里 15.8 秒的导航有 8 次落在 /music、3 次落在 /tasks，且分布均匀。
 * 这两个页面都用 React.lazy 加载重组件（MusicWorkspace 等）。
 *
 * 如果 chunk 请求偶尔慢，Suspense 就会一直显示 Loading，
 * 导航本身很快但"页面可交互"要等——这正是 15.8 秒的形态。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[chunk] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/music', '/tasks', '/library', '/design'];
const N = Number(process.argv[2] ?? 6);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const MARK = `(() => {
  window.__aapResources = [];
  if (!window.__aapResObserved) {
    window.__aapResObserved = true;
    new PerformanceObserver(list => {
      for (const entry of list.getEntries()) {
        if (entry.initiatorType === 'script' || entry.name.endsWith('.tsx') || entry.name.endsWith('.ts') || entry.name.endsWith('.js')) {
          window.__aapResources.push({ name: entry.name.split('/').pop(), dur: Math.round(entry.duration) });
        }
      }
    }).observe({ type: 'resource', buffered: false });
  }
  return true;
})()`;

for (const route of ROUTES) {
  const times = [];
  for (let i = 0; i < N; i += 1) {
    // 先到一个中立项，让目标路由的 chunk 每次都要重新拉
    await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).catch(() => {});
    await page.evaluate(MARK).catch(() => {});
    await sleep(300);

    const t0 = Date.now();
    await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 40_000 }).catch(() => {});
    const navMs = Date.now() - t0;

    // 等页面真的有内容（等价于 Suspense 结束）
    let readyMs = null;
    const deadline = Date.now() + 20_000;
    while (Date.now() < deadline) {
      const ok = await page.evaluate('Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))').catch(() => false);
      if (ok) { readyMs = Date.now() - t0; break; }
      await sleep(100);
    }

    const slowResources = await page.evaluate(`JSON.stringify((window.__aapResources || []).filter(r => r.dur > 300).slice(0, 5))`).catch(() => '[]');
    times.push({ navMs, readyMs, slow: JSON.parse(slowResources) });
    await sleep(150);
  }

  console.log(`\n${route}`);
  for (const [i, t] of times.entries()) {
    const flag = (t.readyMs ?? 0) > 5000 ? '  ⚠' : '';
    console.log(`  #${i + 1} nav=${String(t.navMs).padStart(5)}ms  就绪=${String(t.readyMs ?? -1).padStart(6)}ms${flag}${t.slow.length ? '  慢资源:' + t.slow.map(s => `${s.name}(${s.dur}ms)`).join(',') : ''}`);
  }
}

await session.finish().catch(() => {});
