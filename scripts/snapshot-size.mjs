/**
 * /projects 页面的快照体积与耗时。
 *
 * A02 与 A08 是基准里仅有的两个超时任务，它们的共同点是 startUrl 都是 /projects，
 * 而该页有 370 个项目卡。其他任务访问 /tasks、/assets 等轻页面都能过。
 *
 * 如果 /projects 的可访问性树比其他页大一个数量级，那 Agent 每轮的 snapshot
 * 就会把模型请求撑爆——这能同时解释"超时"和"modelRequests 为 null"。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[snap] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/projects', '/tasks', '/assets', '/library', '/workflows', '/settings'];

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

for (const route of ROUTES) {
  const t0 = Date.now();
  await navigateWithHealing(page, ORIGIN + route, {
    timeoutMs: 30_000,
    readState: () => page.evaluate(`(() => ({
      currentUrl: location.href, readyState: document.readyState,
      bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
      hasMainContent: Boolean(document.querySelector('h1, main')),
    }))()`),
  }).catch(() => {});
  const navMs = Date.now() - t0;
  await sleep(1200);

  const stats = await page.evaluate(`JSON.stringify((() => {
    const all = document.querySelectorAll('*');
    let interactive = 0;
    for (const el of all) {
      if (/^(A|BUTTON|INPUT|SELECT|TEXTAREA)$/.test(el.tagName)
        || el.getAttribute('role') === 'button'
        || el.hasAttribute('tabindex')) interactive += 1;
    }
    return {
      nodes: all.length,
      interactive,
      textLen: document.body ? document.body.innerText.length : 0,
      height: document.body ? document.body.scrollHeight : 0,
    };
  })())`).catch(() => '{}');

  const s = JSON.parse(stats);
  console.log(`${route.padEnd(11)} nav=${String(navMs).padStart(5)}ms  节点=${String(s.nodes).padStart(5)}  可交互=${String(s.interactive).padStart(4)}  文本=${String(s.textLen).padStart(6)}  高=${s.height}px`);
}

await session.finish().catch(() => {});
