/**
 * 稳定复现：/workflows 在特定前置路由之后会卡 30 秒以上。
 *
 * evaluate-after-goto.mjs 多次跑出的模式：
 *   ... /design goto=63ms → /settings goto=203ms → /workflows goto=33236ms
 * 而 /workflows 单独打只要 55-300ms。
 *
 * 这个脚本反复走同一条前置链，统计 /workflows 的命中率，并记录慢的时候
 * 页面上究竟发生了什么（导航类型、是否触发 Service Worker 冷启动）。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[wf] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 8);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

async function goto(route, label) {
  const t0 = Date.now();
  try {
    await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 60_000 });
    return { route, label, ms: Date.now() - t0, ok: true };
  } catch (e) {
    return { route, label, ms: Date.now() - t0, ok: false, err: String(e?.message ?? e).slice(0, 60) };
  }
}

const results = [];
for (let i = 1; i <= N; i += 1) {
  // 走完整的前置链
  const chain = [];
  for (const r of ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings']) {
    const g = await goto(r, `pre${i}`);
    chain.push(`${r}=${g.ms}`);
    await sleep(60);
  }
  const before = Date.now();
  const wf = await goto('/workflows', `wf${i}`);
  const gapSinceLast = Math.round((Date.now() - before) / 1000);
  results.push(wf);
  const flag = wf.ms > 5000 ? '  ⚠ 慢' : '';
  console.log(`#${i} ${chain.join(' ')}  →  /workflows=${wf.ms}ms${flag}`);
  await sleep(60);
}

const slow = results.filter(r => r.ms > 5000);
console.log(`\n${results.length} 次 /workflows：${slow.length} 次慢于 5 秒`);
if (slow.length) {
  const ms = slow.map(r => r.ms).sort((a, b) => a - b);
  console.log(`  慢的分布: ${ms.join(', ')}ms`);
}

await session.finish().catch(() => {});
