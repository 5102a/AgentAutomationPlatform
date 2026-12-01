/**
 * chrome.debugger 中继层的直接压力测量。
 *
 * 结论逐步收敛到：导航和 Agent 任务都受同一个 6–8% 的偶发卡顿影响，
 * 而两者共用的只有一条链路——扩展的 chrome.debugger.sendCommand。
 *
 * 这个脚本绕开导航与 Agent，只反复发最轻的 CDP 命令，
 * 看这条链路本身是否有偶发长尾。如果有，就把责任范围钉死在扩展层；
 * 如果一直很稳，说明卡顿发生在更高层（任务调度或模型交互）。
 */
import path from 'node:path';
import os from 'node:os';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[cdp] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 300);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 }).catch(() => {});

const times = [];
const fails = [];
for (let i = 1; i <= N; i += 1) {
  const t0 = Date.now();
  try {
    await page.sendCDP('Runtime.evaluate', { expression: '1+1', returnByValue: true });
    times.push(Date.now() - t0);
  } catch (error) {
    fails.push({ i, ms: Date.now() - t0, err: String(error?.message ?? error).slice(0, 70) });
  }
  if (i % 50 === 0) {
    const sorted = [...times].sort((a, b) => a - b);
    const at = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
    console.log(`  ${i}/${N}  median=${at(0.5)}ms  p90=${at(0.9)}ms  p99=${at(0.99)}ms  max=${sorted.at(-1) ?? 0}ms  失败=${fails.length}`);
  }
}

const sorted = [...times].sort((a, b) => a - b);
const at = p => sorted[Math.min(sorted.length - 1, Math.floor(sorted.length * p))] ?? 0;
console.log(`\n=== 纯 CDP 命令 ${N} 次 ===`);
console.log(`成功 ${times.length} · 失败 ${fails.length}`);
console.log(`median=${at(0.5)}ms  p90=${at(0.9)}ms  p99=${at(0.99)}ms  p999=${at(0.999)}ms  max=${sorted.at(-1)}ms`);
console.log(`>1s: ${times.filter(t => t > 1000).length}  >3s: ${times.filter(t => t > 3000).length}  >10s: ${times.filter(t => t > 10000).length}`);
if (fails.length) {
  console.log('\n失败样本：');
  for (const f of fails.slice(0, 5)) console.log(`  #${f.i} ${f.ms}ms ${f.err}`);
}

await session.finish().catch(() => {});
