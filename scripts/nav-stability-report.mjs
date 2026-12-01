/**
 * 量化 ACP 站点导航的稳定性：把"慢"和"失败"分开统计。
 *
 * 这两个指标混在一起会得出错误结论。真实数据显示：
 * - dev 模式下慢导航约 5%，但失败几乎全部来自"宿主比调用方先超时"；
 * - production 构建下慢仍有约 7%，但失败为 0。
 * 也就是说"慢"是环境固有的（Vite 按需编译、重页面首帧），
 * 而"失败"才是我们该消灭的，两者需要不同的应对。
 *
 * 用法：node scripts/nav-stability-report.mjs [--origin URL] [--rounds N]
 */
import { setTimeout as sleep } from 'node:timers/promises';
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const ROUNDS = Number.parseInt(argOf('--rounds', '10'), 10) || 10;
const ROUTES = ['assets', 'library', 'subjects', 'singers', 'music', 'design'];
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const rows = [];
for (let round = 1; round <= ROUNDS; round += 1) {
  for (const route of ROUTES) {
    const started = Date.now();
    try {
      await page.goto(ORIGIN + '/' + route, { waitUntil: 'domcontentloaded', timeoutMs: 60_000 });
      rows.push({ round, route, ms: Date.now() - started, ok: true });
    } catch (error) {
      rows.push({ round, route, ms: Date.now() - started, ok: false, error: String(error?.message ?? error).slice(0, 100) });
    }
    await sleep(250);
  }
}

const total = rows.length;
const failed = rows.filter(r => !r.ok);
const slowOk = rows.filter(r => r.ok && r.ms > 3000);
const fast = rows.filter(r => r.ok && r.ms <= 3000);
const pct = n => ((n / total) * 100).toFixed(1) + '%';

const durations = rows.filter(r => r.ok).map(r => r.ms).sort((a, b) => a - b);
const at = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] ?? 0;

console.log(`站点 ${ORIGIN} · ${ROUNDS} 轮 × ${ROUTES.length} 路由 = ${total} 次导航`);
console.log(`  成功        ${total - failed.length} (${pct(total - failed.length)})`);
console.log(`  其中快(≤3s) ${fast.length} (${pct(fast.length)})`);
console.log(`  其中慢(>3s) ${slowOk.length} (${pct(slowOk.length)})`);
console.log(`  失败        ${failed.length} (${pct(failed.length)}), 最长慢成功 ${durations.at(-1) ?? '-'}ms`);
console.log(`  分位 median=${at(0.5)}ms p90=${at(0.9)}ms p99=${at(0.99)}ms`);
for (const f of failed) console.log(`  FAIL ${f.route} ${f.ms}ms ${f.error}`);

await session.finish().catch(() => {});
process.exit(failed.length === 0 ? 0 : 1);
