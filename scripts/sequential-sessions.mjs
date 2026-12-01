/**
 * 连续多次任务：验证 MCP 会话在长序列下是否会挂住。
 *
 * benchmark 跑到第 N 个任务时出现 req=null 的 150 秒超时，单独跑同一个任务却能过。
 * 这说明问题出在"连续使用"，不在任务本身。
 *
 * 这个脚本只做最简单的只读操作（导航 + 读标题），循环很多次，
 * 每次记录耗时。如果某次开始卡住，就能定位到需要多少次才出问题。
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
    const m = String(r?.message ?? r).slice(0, 160);
    if (!/superseded|Target closed|Detached while handling|has been closed|did not respond|EXTENSION_TIMEOUT/i.test(m)) {
      console.error(`[seq] ${e}: ${m}`);
    }
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];
const N = Number(process.argv[2] ?? 60);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);

// 每个任务用独立的 connect/finish 周期——模拟 benchmark 里"一个任务一个会话"
const rows = [];
for (let i = 1; i <= N; i += 1) {
  const route = ROUTES[(i - 1) % ROUTES.length];
  const t0 = Date.now();
  let session = null;
  let phase = 'connect';
  try {
    session = await connectStagehandNative({ ...selected, configFile: CONFIG });
    phase = 'navigate';
    await navigateWithHealing(session.page, ORIGIN + route, {
      timeoutMs: 25_000,
      readState: () => session.page.evaluate(`(() => ({
        currentUrl: location.href, readyState: document.readyState,
        bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
        hasMainContent: Boolean(document.querySelector('h1, main')),
      }))()`),
    });
    phase = 'read';
    const title = await session.page.evaluate('document.title').catch(() => '');
    rows.push({ i, route, ok: true, ms: Date.now() - t0, title });
    console.log(`${String(i).padStart(2)}/${N} ${route.padEnd(11)} ${String(Date.now() - t0).padStart(6)}ms  ${title}`);
  } catch (error) {
    rows.push({ i, route, ok: false, ms: Date.now() - t0, phase, error: String(error?.message ?? error).slice(0, 100) });
    console.log(`${String(i).padStart(2)}/${N} ${route.padEnd(11)} ${String(Date.now() - t0).padStart(6)}ms  FAIL(${phase}) ${String(error?.message ?? error).slice(0, 70)}`);
  } finally {
    phase = 'finish';
    if (session) await session.finish().catch(() => {});
  }
  await sleep(50);
}

const fails = rows.filter(r => !r.ok);
console.log(`\n${rows.length} 个任务 · ${fails.length} 失败`);
if (fails.length) {
  const phases = {};
  for (const f of fails) phases[f.phase] = (phases[f.phase] || 0) + 1;
  console.log('失败阶段分布: ' + JSON.stringify(phases));
  console.log('失败序号: ' + fails.map(f => f.i).join(', '));
}
