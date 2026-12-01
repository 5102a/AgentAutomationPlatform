/**
 * 并发压测：用多个独立任务同时跑，逼近大规模样本。
 *
 * 单标签页串行压测的速度上限是"一次导航 ≈ 1 秒"，要累计 66,352 次零失败
 * 得跑 18 小时以上，不现实。扩展本身支持多任务（tabs 是 Map<task, tab>，
 * 每次 connectStagehandNative 都建独立任务），所以可以并行。
 *
 * 但并发会引入串行压测里不存在的问题：多个任务争用同一个浏览器进程、
 * 同一个 Service Worker 的 CDP 会话。这个脚本的目的不只是攒样本，
 * 更是**验证并发本身是否稳定**——如果并发下失败率显著高于串行，
 * 那说明扩展的并发支持有缺陷，比样本量更重要。
 *
 * 用法：node scripts/concurrent-soak.mjs [--workers 4] [--rounds 25]
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing, evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const event of ['unhandledRejection', 'uncaughtException']) {
  process.on(event, reason => {
    const message = String(reason?.message ?? reason ?? '').slice(0, 200);
    const expected = /superseded|Target closed|Detached while handling|has been closed|did not respond|EXTENSION_TIMEOUT/i.test(message);
    if (!expected) console.error(`[concurrent-soak] ${event}: ${message}`);
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const WORKERS = Math.max(1, Math.min(8, Number.parseInt(argOf('--workers', '4'), 10) || 4));
const ROUNDS = Number.parseInt(argOf('--rounds', '25'), 10) || 25;
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'concurrent-soak.json')));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];

function wilsonUpperBound(failures, total, z = 2.576) {
  if (total === 0) return 1;
  const p = failures / total;
  const denom = 1 + (z * z) / total;
  const center = p + (z * z) / (2 * total);
  const margin = z * Math.sqrt((p * (1 - p)) / total + (z * z) / (4 * total * total));
  return Math.min(1, (center + margin) / denom);
}

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);

const rows = [];
let stopRequested = false;

async function worker(index) {
  let session = null;
  let connects = 0;
  try {
    for (let round = 1; round <= ROUNDS; round += 1) {
      if (stopRequested) break;
      // 每个 worker 各自持有一个独立任务；任务失效时重连一次再继续，
      // 因为一次任务级故障不该让整个 worker 退出统计。
      if (!session) {
        try {
          session = await connectStagehandNative({ ...selected, configFile: CONFIG });
          connects += 1;
        } catch (error) {
          rows.push({ worker: index, round, route: '-', ok: false, ms: 0, connectFailed: true, error: String(error?.message ?? error).slice(0, 120) });
          await sleep(1000);
          continue;
        }
      }
      const route = ROUTES[(round - 1) % ROUTES.length];
      const t0 = Date.now();
      try {
        const healed = await navigateWithHealing(session.page, ORIGIN + route, {
          timeoutMs: 45_000,
          readState: () => session.page.evaluate('({ currentUrl: location.href, readyState: document.readyState, bodyTextLength: document.body ? document.body.innerText.trim().length : 0, hasMainContent: Boolean(document.querySelector("h1, main")) })'),
        });
        // 渲染判定按**时间预算**而不是固定次数：evaluateWhenReady 在并发下
        // 每次可能要重试几次才成功，按次数算会让预算在 2-3 轮里就耗尽，
        // 把一个本来会渲染出来的页面判成失败（并发压测里 90 次出了 3 次这种误判）。
        let rendered = false;
        const renderDeadline = Date.now() + 15000;
        while (Date.now() < renderDeadline) {
          const ok = await evaluateWhenReady(
            () => session.page.evaluate('Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))'),
            { retries: 2, delayMs: 100 },
          ).catch(() => false);
          if (ok) { rendered = true; break; }
          await sleep(150);
        }
        if (!rendered) throw new Error('页面在 15 秒内没有渲染出内容');
        const row = { worker: index, round, route, ok: true, ms: Date.now() - t0, healedFromTimeout: Boolean(healed?.healedFromTimeout) };
        rows.push(row);
      } catch (error) {
        const message = String(error?.message ?? error).slice(0, 140);
        const row = { worker: index, round, route, ok: false, ms: Date.now() - t0, error: message };
        rows.push(row);
        // 任务级故障（标签被关、调试器断开）时丢弃 session，下一轮重建
        if (/did not respond|tab was closed|Target closed|not found|detached/i.test(message)) {
          await session.finish().catch(() => {});
          session = null;
        }
      }
      await sleep(80);
    }
  } finally {
    if (session) await session.finish().catch(() => {});
  }
  return connects;
}

const startedAt = Date.now();
console.log(`并发压测：${WORKERS} 个 worker × ${ROUNDS} 轮 = ${WORKERS * ROUNDS} 次导航\n`);

const progress = setInterval(() => {
  const done = rows.length;
  const fails = rows.filter(r => !r.ok).length;
  const elapsed = Math.round((Date.now() - startedAt) / 1000);
  const rate = elapsed > 0 ? (done / elapsed).toFixed(2) : '0';
  console.log(`  ${done}/${WORKERS * ROUNDS} · 失败 ${fails} · ${elapsed}s · ${rate} 次/秒`);
}, 15_000);

const connects = await Promise.all(Array.from({ length: WORKERS }, (_, i) => worker(i)));
clearInterval(progress);

const total = rows.length;
const failures = rows.filter(r => !r.ok);
const okRows = rows.filter(r => r.ok);
const durations = okRows.map(r => r.ms).sort((a, b) => a - b);
const at = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] ?? 0;

const report = {
  mode: 'concurrent',
  workers: WORKERS,
  rounds: ROUNDS,
  origin: ORIGIN,
  total,
  failures: failures.length,
  failureRate: total ? failures.length / total : 0,
  failureRateUpperBound99: wilsonUpperBound(failures.length, total),
  healed: rows.filter(r => r.healedFromTimeout).length,
  reconnectEvents: connects.reduce((a, b) => a + b, 0),
  elapsedMs: Date.now() - startedAt,
  percentiles: { median: at(0.5), p90: at(0.9), p99: at(0.99), max: durations.at(-1) ?? 0 },
  byWorker: Object.fromEntries(
    Array.from({ length: WORKERS }, (_, i) => {
      const own = rows.filter(r => r.worker === i);
      return [i, { total: own.length, fails: own.filter(r => !r.ok).length }];
    }),
  ),
};

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify({ ...report, rows }, null, 2));

console.log(`\n=== 结果 ===`);
console.log(`模式          ${WORKERS} 并发`);
console.log(`总导航        ${total}`);
console.log(`成功          ${total - failures.length} (${((1 - report.failureRate) * 100).toFixed(3)}%)`);
console.log(`失败          ${failures.length}`);
console.log(`99% 置信上界  ${(report.failureRateUpperBound99 * 100).toFixed(3)}%`);
console.log(`超时自愈      ${report.healed}`);
console.log(`重建任务      ${report.reconnectEvents}`);
console.log(`耗时          ${(report.elapsedMs / 1000).toFixed(0)}s（${(total / (report.elapsedMs / 1000)).toFixed(2)} 次/秒）`);
console.log(`分位          median=${at(0.5)}ms p90=${at(0.9)}ms p99=${at(0.99)}ms max=${durations.at(-1) ?? 0}ms`);
for (const [i, v] of Object.entries(report.byWorker)) {
  console.log(`  worker ${i}: ${v.total} 次 · ${v.fails} 失败`);
}
if (failures.length) {
  console.log('\n失败样本：');
  for (const f of failures.slice(0, 12)) console.log(`  w${f.worker} r${f.round} ${f.route} ${f.ms}ms ${f.error}`);
}
console.log(`\nreport -> ${OUT}`);
process.exit(failures.length === 0 ? 0 : 1);
