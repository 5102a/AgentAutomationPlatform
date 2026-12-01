/**
 * 错误态审计：把接口打成 500，看页面是否给出可读的失败反馈。
 *
 * 之前所有审计都只覆盖"一切正常"的路径。真实用户遇到的是接口挂了、
 * 列表空了、请求超时了——这些状态下的界面质量同样属于"整站调优"。
 *
 * 用 mockRoutes（扩展侧拦截）而不是手工开 Fetch 域：后者一旦没接好
 * 事件处理，所有请求会挂死，测出来的"卡在加载态"其实是脚本自己造成的。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://127.0.0.1:5174';
const OUT = path.resolve(path.join(HERE, '..', '.local', 'error-state-audit.json'));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const PROBE = `(() => {
  const t = (document.body.innerText || '').trim();
  const hasAlert = document.querySelectorAll('[role="alert"],[class*="alert"],[class*="error"],[class*="danger"]').length > 0;
  const errorWords = /失败|错误|出错|无法|重试|稍后|网络异常|加载失败|Error|Failed|Retry/i.test(t);
  const stuckLoading = /正在加载|加载中|Loading/i.test(t) && !errorWords;
  return JSON.stringify({
    textLen: t.length,
    hasAlert,
    errorWords,
    stuckLoading,
    blank: t.length < 40,
    sample: t.slice(0, 150).replace(/\\s+/g, ' '),
  });
})()`;

const ROUTES = ['/tasks', '/assets', '/library', '/music', '/images', '/planning', '/settings'];

const config = await readState(CONFIG);

// 用 mockRoutes 建一条任务：所有 API 请求返回 500。
// mockRoutes 由扩展侧在 Fetch 域拦截，兜底完善（fulfill 失败会放行）。
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({
  ...selected,
  configFile: CONFIG,
  mockRoutes: [
    { urlPattern: '*/api/*', method: 'GET', status: 500, body: { error: 'mock failure' } },
    { urlPattern: '*/material-library/*', method: 'GET', status: 500, body: { error: 'mock failure' } },
  ],
});
const page = session.page;

const rows = [];
for (const route of ROUTES) {
  await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
  await sleep(2500);
  const raw = await page.evaluate(PROBE).catch(() => null);
  let m = null;
  try { m = typeof raw === 'string' ? JSON.parse(raw) : raw; } catch { m = null; }

  const issues = [];
  if (m?.blank) issues.push('完全空白');
  if (m?.stuckLoading) issues.push('卡在加载态');
  if (!m?.errorWords && !m?.hasAlert) issues.push('无错误提示');
  rows.push({ route, ...m, issues });
  console.log(`${route.padEnd(12)} len=${String(m?.textLen ?? 0).padStart(4)} alert=${m?.hasAlert ? 'Y' : 'N'} err=${m?.errorWords ? 'Y' : 'N'} ${issues.length ? '<<< ' + issues.join(' ') : 'ok'}`);
  if (issues.length) console.log(`             样本: ${JSON.stringify(m?.sample)}`);
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));
const bad = rows.filter(r => r.issues?.length);
console.log(`\n${rows.length} 路由 · ${bad.length} 个在接口失败时反馈不充分 · report -> ${OUT}`);
await session.finish().catch(() => {});
