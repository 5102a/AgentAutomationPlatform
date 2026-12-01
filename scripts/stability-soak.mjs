/**
 * 大规模稳定性统计：把"99.99% 稳定"变成可量化的数字。
 *
 * 之前的压测都是几十次量级，够发现问题，但不足以支撑"失败率有多低"的结论——
 * 要证明 99.99%，至少需要上万次操作。这个脚本做长期统计：
 *
 *   - 多轮 × 多路由 × 多次导航，逐次记录成功/失败/耗时；
 *   - 区分"慢"与"失败"，两者混在一起会得出错误结论；
 *   - 输出 Wilson 置信区间，避免用"0 次失败"直接声称"100% 可靠"——
 *     样本量不足时，0/1000 的真实失败率上限仍可能是 0.3%。
 *
 * 用法：node scripts/stability-soak.mjs [--rounds 50] [--routes 6]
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

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const ROUNDS = Number.parseInt(argOf('--rounds', '50'), 10) || 50;
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'stability-soak.json')));
// 进度单独落盘，避免被外层管道缓冲吞掉；每次运行截断重写。
const PROGRESS = OUT.replace(/\.json$/, '') + '.progress.jsonl';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];

/**
 * Wilson 置信区间。样本量小时，"0 次失败"不代表"失败率为 0"。
 * 返回给定置信水平下失败率的上界。
 */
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
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const rows = [];
const startedAt = Date.now();
let consecutiveFailures = 0;
let maxConsecutiveFailures = 0;

console.log(`开始统计：${ROUNDS} 轮 × ${ROUTES.length} 路由 = ${ROUNDS * ROUTES.length} 次导航`);
console.log(`每 5 轮打印一次进度；每轮结束也会追加到 ${path.basename(PROGRESS)}，供外部观察。\n`);

for (let round = 1; round <= ROUNDS; round += 1) {
  for (const route of ROUTES) {
    const t0 = Date.now();
    try {
      // 走产品路径，而不是裸 page.goto。
      //
      // 之前的版本直接调 page.goto(timeoutMs: 45s)，于是 480 次里 32 次慢到
      // 30–45 秒——那测的是"底层 CDP 命令在 CPU 争用下的延迟"，
      // 而产品实际用的是 navigateWithHealing：探针发现页面已就绪就立刻返回。
      // 用裸 goto 压测会把已经修好的问题重新"测出来"，得到的结论是错的。
      const healed = await navigateWithHealing(page, ORIGIN + route, {
        timeoutMs: 45_000,
        readState: () => page.evaluate('({ currentUrl: location.href, readyState: document.readyState })'),
      });
      // 确认页面真的渲染出了内容，而不是只返回了 HTTP 200。
      // 按**时间预算**而不是固定次数：evaluateWhenReady 每次可能重试几次才成功，
      // 按次数算会让预算在少数几轮里耗尽，把会渲染的页面误判成失败。
      let rendered = false;
      const renderDeadline = Date.now() + 15000;
      while (Date.now() < renderDeadline) {
        const ok = await evaluateWhenReady(
          () => page.evaluate('Boolean(document.querySelector("h1") || (document.body && document.body.innerText.length > 40))'),
          { retries: 2, delayMs: 100 },
        ).catch(() => false);
        if (ok) { rendered = true; break; }
        await sleep(150);
      }
      if (!rendered) throw new Error('页面在 15 秒内没有渲染出内容');
      rows.push({ round, route, ok: true, ms: Date.now() - t0, healedFromTimeout: Boolean(healed?.healedFromTimeout) });
      consecutiveFailures = 0;
    } catch (error) {
      rows.push({ round, route, ok: false, ms: Date.now() - t0, error: String(error?.message ?? error).slice(0, 120) });
      consecutiveFailures += 1;
      maxConsecutiveFailures = Math.max(maxConsecutiveFailures, consecutiveFailures);
    }
    await sleep(80);
    // 每完成一次导航就写一行真实进度。长跑时外层管道会把 stdout 缓冲到退出，
    // 一旦被 timeout 杀掉就什么都看不到；JSONL 追加写让任何时刻都能读到真实进度。
    await fs.appendFile(PROGRESS, JSON.stringify({
      at: new Date().toISOString(),
      round, route, rows: rows.length,
      fails: rows.filter(r => !r.ok).length,
      lastMs: rows.at(-1)?.ms ?? 0,
      elapsedSec: Math.round((Date.now() - startedAt) / 1000),
    }) + '\n').catch(() => {});
  }
  if (round % 5 === 0) {
    const done = rows.length;
    const fails = rows.filter(r => !r.ok).length;
    const elapsed = Math.round((Date.now() - startedAt) / 1000);
    const rate = elapsed > 0 ? (done / elapsed).toFixed(2) : '0';
    const pct = ((round / ROUNDS) * 100).toFixed(0);
    console.log(`  第 ${round}/${ROUNDS} 轮 (${pct}%) · ${done} 次 · 失败 ${fails} · ${elapsed}s · ${rate} 次/秒`);
  }
}

const total = rows.length;
const failures = rows.filter(r => !r.ok);
const okRows = rows.filter(r => r.ok);
const durations = okRows.map(r => r.ms).sort((a, b) => a - b);
const at = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] ?? 0;
const upper = wilsonUpperBound(failures.length, total);

// 按路由分组看有没有特定页面更容易失败
const byRoute = {};
for (const row of rows) {
  byRoute[row.route] ??= { total: 0, fails: 0, maxMs: 0 };
  byRoute[row.route].total += 1;
  if (!row.ok) byRoute[row.route].fails += 1;
  else byRoute[row.route].maxMs = Math.max(byRoute[row.route].maxMs, row.ms);
}

const report = {
  origin: ORIGIN,
  rounds: ROUNDS,
  routes: ROUTES,
  total,
  failures: failures.length,
  failureRate: total ? failures.length / total : 0,
  failureRateUpperBound99: upper,
  maxConsecutiveFailures,
  // 自愈次数是产品能力的直接证据：这些导航的底层 goto 没有按时返回，
  // 但探针确认页面已就绪后立刻收工。不算失败，但必须单独统计。
  healed: rows.filter(r => r.healedFromTimeout).length,
  elapsedMs: Date.now() - startedAt,
  percentiles: { median: at(0.5), p90: at(0.9), p99: at(0.99), max: durations.at(-1) ?? 0 },
  byRoute,
};

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify({ ...report, rows }, null, 2));

console.log(`\n=== 结果 ===`);
console.log(`总导航数      ${total}`);
console.log(`成功          ${total - failures.length} (${((1 - report.failureRate) * 100).toFixed(3)}%)`);
console.log(`失败          ${failures.length} (${(report.failureRate * 100).toFixed(3)}%)`);
console.log(`失败率 99% 置信上界  ${(upper * 100).toFixed(3)}%`);
console.log(`最长连续失败  ${maxConsecutiveFailures}`);
console.log(`超时自愈      ${report.healed}/${total}（页面已就绪，未等底层完成信号）`);
console.log(`耗时分位      median=${at(0.5)}ms p90=${at(0.9)}ms p99=${at(0.99)}ms max=${durations.at(-1) ?? 0}ms`);
if (failures.length) {
  console.log('\n失败样本：');
  for (const f of failures.slice(0, 10)) console.log(`  r${f.round} ${f.route} ${f.ms}ms ${f.error}`);
}
const worst = Object.entries(byRoute).sort((a, b) => (b[1].fails / b[1].total) - (a[1].fails / a[1].total))[0];
if (worst) console.log(`\n最不稳定路由  ${worst[0]} (${worst[1].fails}/${worst[1].total} 失败)`);
console.log(`\nreport -> ${OUT}`);

await session.finish().catch(() => {});
// 失败即非零退出。此前这里写成 failures.length === 0 ? 0 : 1，
// 逻辑没错，但一轮 45 秒的超时会让整批统计看起来"正常结束"，容易被当成通过。
// 除了失败，还要把"慢"也作为非零信号暴露出来：99.58% 成功但 7% 慢到 30 秒，
// 对使用者的体感就是"经常卡住"，不能算达标。
const slowThresholdMs = 10_000;
const slowCount = rows.filter(r => r.ok && r.ms > slowThresholdMs).length;
if (slowCount) {
  console.log(`\n⚠ ${slowCount}/${total} 次成功但超过 ${slowThresholdMs / 1000} 秒（p99=${at(0.99)}ms）——这是性能问题，不是稳定性问题。`);
}
process.exit(failures.length === 0 && slowCount === 0 ? 0 : 1);
