/**
 * 路由切换 vs 固定路由：确认长尾是否由"切换"触发。
 *
 * 数据对比：
 *   - 固定打同一路由 150 次：0 次 >5s
 *   - 轮换 8 个路由 120 次：11 次 >5s（9.2%），且序号成对出现
 *     （10,11 / 60,61 / 76,77）
 *
 * "成对"很像 Chrome 在两次导航之间做某种后台工作（渲染进程切换、
 * 合成器重建），下一次导航要等它结束。这个脚本用受控对比验证。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[cmp] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 40);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);

async function runCase(label, routes) {
  const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
  const page = session.page;
  const times = [];
  const slowIdx = [];
  try {
    for (let i = 1; i <= N; i += 1) {
      const route = routes[(i - 1) % routes.length];
      const t0 = Date.now();
      try {
        await navigateWithHealing(page, ORIGIN + route, {
          timeoutMs: 30_000,
          readState: () => page.evaluate(`(() => ({
            currentUrl: location.href, readyState: document.readyState,
            bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
            hasMainContent: Boolean(document.querySelector('h1, main')),
          }))()`),
        });
      } catch {}
      const ms = Date.now() - t0;
      times.push(ms);
      if (ms > 5000) slowIdx.push(i);
      await sleep(80);
    }
  } finally {
    await session.finish().catch(() => {});
  }
  const s = [...times].sort((a, b) => a - b);
  const at = p => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  console.log(`${label.padEnd(22)} median=${String(at(0.5)).padStart(5)} p90=${String(at(0.9)).padStart(5)} p99=${String(at(0.99)).padStart(6)} max=${String(s.at(-1)).padStart(6)}  >5s=${slowIdx.length}${slowIdx.length ? '  序号:' + slowIdx.join(',') : ''}`);
  return times;
}

console.log(`每种模式 ${N} 次导航\n`);
await runCase('固定一个路由', ['/']);
await runCase('轮换两个路由', ['/', '/tasks']);
await runCase('轮换八个路由', ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows']);
