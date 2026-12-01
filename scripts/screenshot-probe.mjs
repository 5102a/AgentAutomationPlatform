/**
 * 截图能力的直接验证。
 *
 * A08（整页 + 视口两张截图）卡满 150 秒超时，modelRequests 为 null，
 * 说明一次模型请求都没发出——问题在任务初始化或截图本身，不在推理。
 *
 * 直接通过 MCP 工具发一次截图，看是哪一步不动。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[shot] ${e}: ${String(r?.message ?? r).slice(0, 160)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 });
await sleep(1200);
console.log('页面已就绪');

// 1. 视口截图（page.screenshot）
const t1 = Date.now();
try {
  const buf = await page.screenshot({ type: 'png' });
  console.log(`视口截图: ok ${Date.now() - t1}ms  ${buf?.length ?? 0} bytes`);
} catch (e) {
  console.log(`视口截图: FAIL ${Date.now() - t1}ms  ${String(e?.message ?? e).slice(0, 130)}`);
}

// 2. 整页截图
const t2 = Date.now();
try {
  const buf = await page.screenshot({ type: 'png', fullPage: true });
  console.log(`整页截图: ok ${Date.now() - t2}ms  ${buf?.length ?? 0} bytes`);
} catch (e) {
  console.log(`整页截图: FAIL ${Date.now() - t2}ms  ${String(e?.message ?? e).slice(0, 130)}`);
}

// 3. 走 CDP 的 Page.captureScreenshot（产品实际用的路径）
const t3 = Date.now();
try {
  const r = await page.sendCDP('Page.captureScreenshot', { format: 'png' });
  console.log(`CDP 截图: ok ${Date.now() - t3}ms  ${r?.data?.length ?? 0} base64 字符`);
} catch (e) {
  console.log(`CDP 截图: FAIL ${Date.now() - t3}ms  ${String(e?.message ?? e).slice(0, 130)}`);
}

await session.finish().catch(() => {});
