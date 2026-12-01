/**
 * /projects 页面的截图耗时测量。
 *
 * A08 单独跑能过、连续跑必超时，且该页有 370 个项目卡。
 * 整页截图的高度随内容线性增长，这里量一下真实耗时与体积。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[shot] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

await page.goto(ORIGIN + '/projects', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 });
await sleep(2000);

const dims = await page.evaluate('JSON.stringify({h: document.body.scrollHeight, w: document.body.scrollWidth, cards: document.querySelectorAll("*").length})');
console.log('页面尺寸与节点数: ' + dims);

for (const [label, opts] of [
  ['视口 JPEG', { type: 'jpeg', quality: 55 }],
  ['整页 JPEG', { type: 'jpeg', quality: 55, fullPage: true, timeout: 25_000 }],
  ['整页 PNG', { type: 'png', fullPage: true, timeout: 25_000 }],
]) {
  const t0 = Date.now();
  try {
    const b = await page.screenshot(opts);
    console.log(`${label}: ok ${Date.now() - t0}ms  ${(b.length / 1024).toFixed(0)}KB`);
  } catch (e) {
    console.log(`${label}: FAIL ${Date.now() - t0}ms  ${String(e?.message ?? e).slice(0, 100)}`);
  }
}

await session.finish().catch(() => {});
