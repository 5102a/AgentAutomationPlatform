/**
 * 探针超时后，后续命令是否被拖慢。
 *
 * evaluateWhenReady 现在给单次探针 3 秒上限。超时后底层请求仍在扩展里跑，
 * 理论上会占用 CDP 通道——延迟应答账本存在就是为了应对这种情况。
 *
 * 但如果超时的探针会拖慢后续命令，那这个改动就是负优化。这里实测。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[late] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 });
await sleep(800);

// 基线：正常探针
const baseline = [];
for (let i = 0; i < 10; i += 1) {
  const t0 = Date.now();
  await evaluateWhenReady(() => page.evaluate('1+1'), { timeoutMs: 3000 });
  baseline.push(Date.now() - t0);
}
console.log('基线探针: ' + baseline.map(t => t + 'ms').join(' '));

// 制造一次超时：让探针打一个永不返回的表达式
console.log('\n制造一次探针超时...');
const tTimeout = Date.now();
await evaluateWhenReady(
  () => page.evaluate('new Promise(() => {})'),
  { retries: 0, timeoutMs: 800 },
).catch(() => {});
console.log(`  超时耗时: ${Date.now() - tTimeout}ms`);

// 超时之后立刻测后续命令是否被拖慢
const after = [];
for (let i = 0; i < 10; i += 1) {
  const t0 = Date.now();
  await evaluateWhenReady(() => page.evaluate('1+1'), { timeoutMs: 3000 });
  after.push(Date.now() - t0);
  await sleep(100);
}
console.log('超时后探针: ' + after.map(t => t + 'ms').join(' '));

const avg = list => Math.round(list.reduce((a, b) => a + b, 0) / list.length);
console.log(`\n基线均值 ${avg(baseline)}ms · 超时后均值 ${avg(after)}ms`);

await session.finish().catch(() => {});
