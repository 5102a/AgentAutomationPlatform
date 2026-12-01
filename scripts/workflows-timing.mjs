/**
 * /workflows 单路由的反复导航计时。
 *
 * 压测里这一条反复出现 35 秒，而其它路由都在 1 秒级。先把范围缩到单条路由，
 * 确认慢是稳定的还是偶发的，以及慢的时候页面到底处在什么状态。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => { const m = String(r?.message ?? r).slice(0, 160); if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[wf] ${e}: ${m}`); });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUNDS = Number(process.argv[2] ?? 6);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const probe = () => page.evaluate(`JSON.stringify({
  url: location.href, ready: document.readyState,
  len: document.body ? document.body.innerText.length : 0,
  links: document.querySelectorAll('a,button').length,
})`);

for (let i = 1; i <= ROUNDS; i += 1) {
  const t0 = Date.now();
  let gotoMs = 0, gotoErr = null;
  try {
    await page.goto(ORIGIN + '/workflows', { waitUntil: 'domcontentloaded', timeoutMs: 45_000 });
    gotoMs = Date.now() - t0;
  } catch (error) {
    gotoErr = String(error?.message ?? error).slice(0, 90);
  }
  let state = null;
  try { state = await evaluateWhenReady(probe, { retries: 2, delayMs: 100 }); } catch (e) { state = 'probe failed: ' + String(e?.message).slice(0, 60); }
  console.log(`#${i} goto=${gotoMs}ms${gotoErr ? ' ERR ' + gotoErr : ''}  state=${state}`);
  await sleep(300);
}

// 再测一次"直接 goto /"做对照
const t0 = Date.now();
await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeoutMs: 45_000 }).catch(() => {});
console.log(`对照 / : ${Date.now() - t0}ms`);

await session.finish().catch(() => {});
