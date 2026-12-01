/**
 * 路由切换成本：从一个路由跳到另一个，与反复打同一路由的差别。
 *
 * 压测数据显示 /workflows 中位 1 秒，但周期性出现 22–35 秒；
 * 而单独反复打 /workflows 时只要 72–311ms。差别在于压测是连续切换 8 个路由。
 *
 * 这个脚本对照两种模式：
 *   A. 反复打同一路由（已测，快）
 *   B. 依次切换路由（压测的模式）
 * 如果 B 明显慢，慢就在"切换"这件事上，而不是某个页面本身。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[switch] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

async function nav(route) {
  const t0 = Date.now();
  try {
    await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 50_000 });
    return { route, ms: Date.now() - t0, ok: true };
  } catch (error) {
    return { route, ms: Date.now() - t0, ok: false, err: String(error?.message ?? error).slice(0, 70) };
  }
}

console.log('A. 反复打 /workflows × 5');
for (let i = 0; i < 5; i += 1) {
  const r = await nav('/workflows');
  console.log(`  ${String(r.ms).padStart(6)}ms ${r.ok ? '' : 'ERR ' + r.err}`);
  await sleep(200);
}

console.log('\nB. 依次切换 8 个路由 × 3 轮');
for (let round = 1; round <= 3; round += 1) {
  const line = [];
  for (const route of ROUTES) {
    const r = await nav(route);
    line.push(`${route}=${r.ms}${r.ok ? '' : '!'}`);
    await sleep(200);
  }
  console.log(`  round${round}: ${line.join(' ')}`);
}

console.log('\nC. 再反复打 /workflows × 3（看切换后是否变慢）');
for (let i = 0; i < 3; i += 1) {
  const r = await nav('/workflows');
  console.log(`  ${String(r.ms).padStart(6)}ms ${r.ok ? '' : 'ERR ' + r.err}`);
  await sleep(200);
}

await session.finish().catch(() => {});
