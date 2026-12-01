/**
 * 复现 /settings → /workflows 的卡死。
 *
 * 压测里这个转换连续两次出现 30–53 秒，而单独打 /workflows 只要 200ms。
 * 这个脚本交替两种顺序，确认是不是特定顺序触发。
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
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[repro] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const EXPR = 'Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))';

async function nav(route, timeoutMs = 30_000) {
  const t0 = Date.now();
  try {
    await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs });
    return { ms: Date.now() - t0, ok: true };
  } catch (error) {
    return { ms: Date.now() - t0, ok: false, err: String(error?.message ?? error).slice(0, 60) };
  }
}

async function renderCheck(label) {
  const t0 = Date.now();
  for (let i = 0; i < 15; i += 1) {
    const ok = await page.evaluate(EXPR).catch(() => false);
    if (ok) return { ms: Date.now() - t0, ok: true, tries: i + 1 };
    await sleep(200);
  }
  return { ms: Date.now() - t0, ok: false, tries: 15 };
}

const cases = [
  ['settings -> workflows', ['/settings', '/workflows']],
  ['library -> workflows', ['/library', '/workflows']],
  ['tasks -> workflows', ['/tasks', '/workflows']],
  ['workflows -> workflows', ['/workflows', '/workflows']],
  ['design -> settings -> workflows', ['/design', '/settings', '/workflows']],
];

for (const [label, routes] of cases) {
  const parts = [];
  for (const route of routes) {
    const n = await nav(route);
    parts.push(`${route}:${n.ms}ms${n.ok ? '' : '!'}`);
    await sleep(150);
  }
  const render = await renderCheck();
  console.log(`${label.padEnd(30)} ${parts.join(' -> ')}  渲染=${render.ok ? 'Y' : 'N'}(${render.ms}ms,${render.tries}次)`);
  await sleep(300);
}

await session.finish().catch(() => {});
