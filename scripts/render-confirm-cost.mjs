/**
 * 渲染确认循环本身的耗时。
 *
 * 150 次纯导航全部 1.0 秒、零慢速；400 次纯 CDP 命令 median 1ms、零慢速。
 * 而 800 次压测却有 6.75% 超过 10 秒。
 *
 * 压测比这两者多做了一件事：导航之后用 evaluateWhenReady 反复确认页面真的渲染出内容。
 * 如果慢在这里，那"长尾"其实是确认逻辑的问题，不是浏览器的问题。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing, evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[render] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];
const N = Number(process.argv[2] ?? 120);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const READ = `JSON.stringify((() => ({
  state: document.readyState,
  len: document.body ? document.body.innerText.length : 0,
  h1: Boolean(document.querySelector('h1')),
}))())`;

const navTimes = [];
const renderTimes = [];
const probesUsed = [];

for (let i = 1; i <= N; i += 1) {
  const route = ROUTES[(i - 1) % ROUTES.length];

  const tNav = Date.now();
  try {
    await navigateWithHealing(page, ORIGIN + route, {
      timeoutMs: 30_000,
      readState: () => page.evaluate(`(() => ({
        currentUrl: location.href, readyState: document.readyState,
        bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
        hasMainContent: Boolean(document.querySelector('h1, main')),
      }))()`),
    });
  } catch {}
  navTimes.push(Date.now() - tNav);

  // 复刻压测的渲染确认
  const tRender = Date.now();
  let probes = 0;
  let rendered = false;
  const deadline = Date.now() + 15_000;
  while (Date.now() < deadline) {
    probes += 1;
    const ok = await evaluateWhenReady(
      () => page.evaluate('Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))'),
      { retries: 2, delayMs: 100 },
    ).catch(() => false);
    if (ok) { rendered = true; break; }
    await sleep(150);
  }
  renderTimes.push(Date.now() - tRender);
  probesUsed.push(probes);

  if (i % 20 === 0) {
    const s = [...renderTimes].sort((a, b) => a - b);
    const at = p => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
    console.log(`  ${i}/${N}  渲染确认 median=${at(0.5)}ms p90=${at(0.9)}ms max=${s.at(-1)}ms  >5s=${s.filter(x => x > 5000).length} 未渲染=${renderTimes.length - renderTimes.filter((_, k) => probesUsed[k] && s[k] !== undefined).length}`);
  }
}

const stat = (list, label) => {
  const s = [...list].sort((a, b) => a - b);
  const at = p => s[Math.min(s.length - 1, Math.floor(s.length * p))] ?? 0;
  console.log(`${label}: n=${s.length} median=${at(0.5)} p90=${at(0.9)} p99=${at(0.99)} max=${s.at(-1)}  >5s=${s.filter(x => x > 5000).length}`);
};

console.log('\n=== 结果 ===');
stat(navTimes, '导航');
stat(renderTimes, '渲染确认');
console.log(`探针次数分布: ${JSON.stringify(Object.entries(probesUsed.reduce((a, v) => (a[v] = (a[v] || 0) + 1, a), {})).sort())}`);
console.log(`导航慢的序号: ${navTimes.map((t, i) => t > 5000 ? i + 1 : null).filter(Boolean).join(',') || '无'}`);
console.log(`渲染慢的序号: ${renderTimes.map((t, i) => t > 5000 ? i + 1 : null).filter(Boolean).join(',') || '无'}`);

await session.finish().catch(() => {});
