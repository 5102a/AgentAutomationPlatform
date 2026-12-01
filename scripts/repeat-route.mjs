/**
 * 反复访问 /projects：验证是否是"访问次数"而非"页面复杂度"导致退化。
 *
 * 基准里 A02、A08 都打 /projects，都超时。但该页并不比 /tasks 复杂
 * （330 节点 vs 675 节点）。而 snapshot-size 测试里第 6 次导航（/settings）
 * 突然从 1 秒涨到 36.9 秒——说明退化与"已经访问过多少次"有关。
 *
 * 这个脚本连续访问 /projects 很多次，观察第几次开始变慢。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing } from '../mcp/browser_task/stagehand-navigation-heal.mjs';
import { normalizeRoute } from './lib/routes.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[loop] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 20);
const ROUTE = normalizeRoute(process.argv[3] ?? '/projects');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const times = [];
for (let i = 1; i <= N; i += 1) {
  const t0 = Date.now();
  let ok = true;
  try {
    await navigateWithHealing(page, ORIGIN + ROUTE, {
      timeoutMs: 40_000,
      readState: () => page.evaluate(`(() => ({
        currentUrl: location.href, readyState: document.readyState,
        bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
        hasMainContent: Boolean(document.querySelector('h1, main')),
      }))()`),
    });
  } catch { ok = false; }
  const ms = Date.now() - t0;
  times.push(ms);
  const flag = ms > 5000 ? '  ⚠' : '';
  console.log(`${String(i).padStart(2)}/${N} ${ROUTE.padEnd(10)} ${String(ms).padStart(6)}ms${ok ? '' : ' FAIL'}${flag}`);
  await sleep(100);
}

const slow = times.filter(t => t > 5000);
console.log(`\n${times.length} 次：${slow.length} 次 >5s`);
if (slow.length) console.log('慢的序号: ' + times.map((t, i) => t > 5000 ? i + 1 : null).filter(Boolean).join(', '));

await session.finish().catch(() => {});
