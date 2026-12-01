/**
 * 判定"每第 8 次就慢"到底是周期计数还是 /workflows 本身。
 *
 * 已知：
 *   - 轮换 8 个路由，第 8/24/40 次慢，而那几次正好都是 /workflows
 *   - 单独连打 /workflows 20 次全快
 *   - 任意单个前置页 → /workflows 也全快
 *
 * 两种可能：
 *   A. 是"每第 8 次"这个周期本身（Chrome 侧某种周期性工作）
 *   B. 是 /workflows 在这个特定序列里被触发
 *
 * 区分方法：用 7 个路由轮换（不含 /workflows），看是否仍每第 8 次左右出现慢。
 * 若换成 7 个路由后仍有周期性慢（比如第 7 次），说明是周期；若完全不慢，
 * 说明是 /workflows。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[cycle] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 56);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);

async function runCase(label, routes) {
  const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
  const page = session.page;
  const slow = [];
  const times = [];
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
      if (ms > 5000) slow.push(`${i}${route}`);
      await sleep(60);
    }
  } finally {
    await session.finish().catch(() => {});
  }
  const s = [...times].sort((a, b) => a - b);
  const at = p => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  console.log(`${label.padEnd(20)} n=${N} median=${at(0.5)} p99=${at(0.99)} max=${s.at(-1)}  >5s=${slow.length}${slow.length ? '  ' + slow.join(' ') : ''}`);
}

console.log(`每种模式 ${N} 次\n`);
await runCase('7 路由（无 workflows）', ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings']);
await runCase('8 路由（含 workflows）', ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows']);
