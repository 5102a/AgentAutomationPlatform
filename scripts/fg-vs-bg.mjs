/**
 * 后台标签 vs 前台标签的导航耗时。
 *
 * 排除掉 Service Worker 冷启动之后（空闲 45s 后命令仍只要 8ms），
 * 剩下的最可能解释是：任务标签在后台，Chrome 对后台标签的 Page.navigate
 * 做节流/延迟调度。
 *
 * 这个实验在同一个任务里反复导航，同时记录标签是否前台。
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

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

// 记录导航时标签是否可见/有焦点
const STATE_EXPR = `JSON.stringify({
  visibility: document.visibilityState,
  focused: document.hasFocus(),
})`;

async function readFocus() {
  try {
    const raw = await page.evaluate(STATE_EXPR);
    return JSON.parse(raw);
  } catch { return null; }
}

const fast = [], slow = [];
for (let round = 1; round <= 6; round += 1) {
  for (const route of ROUTES) {
    const before = await readFocus();
    const t0 = Date.now();
    let ok = true;
    try {
      await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 50_000 });
    } catch { ok = false; }
    const ms = Date.now() - t0;
    const rec = { route, ms, ok, before, round };
    if (ms > 5000) { slow.push(rec); console.log(`  ⚠ ${route} ${ms}ms  之前: ${JSON.stringify(before)}`); }
    else fast.push(rec);
    await sleep(60);
  }
  console.log(`round ${round} 完成`);
}

const summarize = (list, label) => {
  if (!list.length) { console.log(`${label}: 无样本`); return; }
  const vis = list.filter(r => r.before?.visibility === 'visible').length;
  const foc = list.filter(r => r.before?.focused).length;
  const ms = list.map(r => r.ms).sort((a, b) => a - b);
  console.log(`${label}: ${list.length} 次 · visible ${vis} · focused ${foc} · median=${ms[Math.floor(ms.length / 2)]}ms`);
};

console.log('\n=== 汇总 ===');
summarize(fast, '快（≤5s）');
summarize(slow, '慢（>5s）');

await session.finish().catch(() => {});
