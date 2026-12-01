/**
 * 定位慢导航的根因：是 goto 本身慢，还是"渲染就绪"轮询慢，还是扩展无响应。
 *
 * 大规模压测发现 480 次导航里 32 次超过 10 秒（p99=35.6s），但成功率 99.58%。
 * 这说明"慢"和"失败"是两回事，必须分开归因：
 *
 *   - gotoMs 大：导航命令本身在等（真慢）；
 *   - readyMs 大：DOMContentLoaded 回来了但页面没渲染（前端问题）；
 *   - 两者都小但总时长巨大：脚本自身开销或扩展队列。
 *
 * 用法：node scripts/nav-profile.mjs [--rounds 30]
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const event of ['unhandledRejection', 'uncaughtException']) {
  process.on(event, reason => {
    const message = String(reason?.message ?? reason ?? '').slice(0, 200);
    const expected = /superseded|Target closed|Detached while handling|has been closed|did not respond|EXTENSION_TIMEOUT/i.test(message);
    if (!expected) console.error(`[nav-profile] ${event}: ${message}`);
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const ROUNDS = Number.parseInt(argOf('--rounds', '30'), 10) || 30;
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'nav-profile.json')));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
// Git Bash（MSYS）会把 `/` 这样的参数重写成 `C:/Program Files/Git/`。
// 审计脚本被自己的命令行坑过两次了，这里统一规范化：接受 `home` / `/` / `C:/...Git/`
// 三种形态，全部还原成以 `/` 开头的路由。
function normalizeRoute(raw) {
  const text = String(raw ?? '').trim();
  if (!text) return '/';
  if (/Git[\\/]$/.test(text) || /^(home|\/)$/i.test(text)) return '/';
  if (/^[A-Za-z]:[\\/]/.test(text)) return '/';
  return text.startsWith('/') ? text : '/' + text;
}

const ROUTES = argOf('--routes', '/,/workflows,/library,/music')
  .split(',')
  .map(normalizeRoute)
  .filter(Boolean);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const rows = [];
console.log(`慢导航归因：${ROUNDS} 轮 × ${ROUTES.length} 路由（${ROUTES.join(' ')}）\n`);

for (let round = 1; round <= ROUNDS; round += 1) {
  for (const route of ROUTES) {
    const t0 = Date.now();
    const row = { round, route, ok: false, gotoMs: 0, readyMs: 0, totalMs: 0, readyState: null, renders: 0, error: null };

    try {
      const gotoStart = Date.now();
      await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 45_000 });
      row.gotoMs = Date.now() - gotoStart;

      const readyStart = Date.now();
      for (let i = 0; i < 25; i += 1) {
        // 导航刚完成时 CDP 会报 "main world not ready"，每次白等满 1 秒超时。
        // 不包这一层，readyMs 里混入的全是超时等待，根本不是渲染耗时。
        const probe = await evaluateWhenReady(
          () => page.evaluate(`(() => ({
            state: document.readyState,
            len: document.body ? document.body.innerText.length : 0,
            h1: Boolean(document.querySelector('h1')),
          }))()`),
          { retries: 2, delayMs: 100 },
        ).catch(() => null);
        row.renders += 1;
        row.readyState = probe?.state ?? null;
        if (probe && (probe.h1 || probe.len > 40)) { row.ok = true; break; }
        await sleep(150);
      }
      row.readyMs = Date.now() - readyStart;
      if (!row.ok) row.error = `未渲染 readyState=${row.readyState}`;
    } catch (error) {
      row.error = String(error?.message ?? error).slice(0, 140);
    }

    row.totalMs = Date.now() - t0;
    rows.push(row);
    const flag = row.totalMs > 5000 ? ' ⚠' : '';
    console.log(
      `r${String(round).padStart(2)} ${route.padEnd(11)} total=${String(row.totalMs).padStart(6)}ms`
      + ` goto=${String(row.gotoMs).padStart(6)}ms ready=${String(row.readyMs).padStart(5)}ms`
      + ` state=${row.readyState ?? '-'} probes=${row.renders}${flag}`
      + (row.ok ? '' : ` FAIL ${row.error}`),
    );
  }
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));

const slow = rows.filter(r => r.totalMs > 5000);
const at = (arr, p) => arr.length ? arr[Math.min(arr.length - 1, Math.floor(arr.length * p))] : 0;
for (const key of ['totalMs', 'gotoMs', 'readyMs']) {
  const v = rows.map(r => r[key]).sort((a, b) => a - b);
  console.log(`\n${key.padEnd(8)} median=${at(v, 0.5)} p90=${at(v, 0.9)} p99=${at(v, 0.99)} max=${v.at(-1)}`);
}
console.log(`\n慢导航（>5s）：${slow.length}/${rows.length}`);
for (const s of slow.sort((a, b) => b.totalMs - a.totalMs).slice(0, 12)) {
  const culprit = s.gotoMs > s.readyMs ? 'goto（导航命令本身）' : 'ready（页面渲染）';
  console.log(`  r${s.round} ${s.route.padEnd(11)} ${String(s.totalMs).padStart(6)}ms 主因=${culprit}`);
}
console.log(`\nreport -> ${OUT}`);
await session.finish().catch(() => {});
