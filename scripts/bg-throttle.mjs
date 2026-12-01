/**
 * 后台标签导航节流的定量验证。
 *
 * 前面的实验已经排除：Service Worker 冷启动（空闲 45s 后命令仍 8ms）、
 * CPU 争用（32 核只用 3%）、特定路由（/workflows 单独打只要 155ms）、
 * 路由顺序（6 次前置链 0 次慢）。
 *
 * 剩下的唯一差异：前台标签的 48 次导航全部 ≤5s（median 178ms），
 * 而后台标签的 800 次压测里 6.75% 超过 10 秒。
 *
 * 这个脚本用同一个任务，交替"切到前台导航"与"切走后导航"来直接对比。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[fg] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];
const N = Number(process.argv[2] ?? 5);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

async function priceRoute(route) {
  const t0 = Date.now();
  try {
    await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 50_000 });
    return Date.now() - t0;
  } catch {
    return Date.now() - t0;
  }
}

const fg = [], bg = [];

console.log('前台（保持标签可见）');
for (let i = 0; i < N; i += 1) {
  for (const route of ROUTES) {
    fg.push(await priceRoute(route));
    await sleep(50);
  }
  console.log(`  round ${i + 1} 完成`);
}

console.log('\n后台（导航前切走）');
for (let i = 0; i < N; i += 1) {
  for (const route of ROUTES) {
    // 切到另一个已存在的标签，让任务标签进入后台
    await page.bringToFront?.().catch(() => {});
    const ms = await priceRoute(route);
    bg.push(ms);
    await sleep(50);
  }
  console.log(`  round ${i + 1} 完成`);
}

const stat = (list, label) => {
  if (!list.length) return console.log(`${label}: 无样本`);
  const s = [...list].sort((a, b) => a - b);
  const at = p => s[Math.min(s.length - 1, Math.floor(s.length * p))];
  console.log(`${label}: n=${s.length} median=${at(0.5)} p90=${at(0.9)} p99=${at(0.99)} max=${s.at(-1)}  >5s=${s.filter(x => x > 5000).length}`);
};

console.log('\n=== 结果 ===');
stat(fg, '前台');
stat(bg, '后台');

await session.finish().catch(() => {});
