/**
 * /workflows 从不同前置页切过去的耗时。
 *
 * 已确认：轮换 8 个路由时第 8、24、40 次（都是 /workflows）卡 42 秒；
 * 而单独连打 /workflows 20 次全部 1.0 秒。
 *
 * 所以触发条件是"从某个特定页面切到 /workflows"。逐个前置页测一遍。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[from] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const PRES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings'];
const TARGET = '/workflows';
const N = Number(process.argv[2] ?? 5);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const readState_ = () => page.evaluate(`(() => ({
  currentUrl: location.href, readyState: document.readyState,
  bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
  hasMainContent: Boolean(document.querySelector('h1, main')),
}))()`);

async function nav(route) {
  const t0 = Date.now();
  try {
    await navigateWithHealing(page, ORIGIN + route, { timeoutMs: 40_000, readState: readState_ });
    return { ms: Date.now() - t0, ok: true };
  } catch {
    return { ms: Date.now() - t0, ok: false };
  }
}

for (const pre of PRES) {
  const times = [];
  for (let i = 0; i < N; i += 1) {
    await nav(pre);
    await sleep(120);
    const r = await nav(TARGET);
    times.push(r.ms);
    await sleep(120);
  }
  const slow = times.filter(t => t > 5000).length;
  const max = Math.max(...times);
  const flag = slow ? '  ⚠' : '';
  console.log(`${pre.padEnd(11)} → ${TARGET.padEnd(11)} ${times.map(t => String(t).padStart(6)).join(' ')}  >5s=${slow}${flag}`);
}

await session.finish().catch(() => {});
