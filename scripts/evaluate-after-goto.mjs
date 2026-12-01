/**
 * 导航后立即 evaluate 的耗时。
 *
 * 压测慢一个数量级，而导航本身只要 200–400ms。差别在压测于每次 goto 后
 * 都做渲染确认（最多 10 次 evaluate）。这个脚本测量：goto 刚返回时
 * evaluate 到底要多久，以及第几次才开始正常返回。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[ev] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/library', '/music', '/design', '/settings', '/workflows', '/assets'];

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const EXPR = 'Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))';

for (const route of ROUTES) {
  const t0 = Date.now();
  await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 45_000 }).catch(() => {});
  const gotoMs = Date.now() - t0;

  const steps = [];
  for (let i = 0; i < 4; i += 1) {
    const e0 = Date.now();
    let ok = null, err = null;
    try { ok = await page.evaluate(EXPR); } catch (e) { err = String(e?.message ?? e).slice(0, 50); }
    steps.push({ ms: Date.now() - e0, ok, err });
    if (ok) break;
    await sleep(200);
  }
  const desc = steps.map(s => s.err ? `${s.ms}ms-ERR` : `${s.ms}ms=${s.ok}`).join('  ');
  console.log(`${route.padEnd(11)} goto=${String(gotoMs).padStart(5)}ms  ${desc}`);
  await sleep(150);
}

await session.finish().catch(() => {});
