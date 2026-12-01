/**
 * 单次导航的逐阶段计时。不做循环、不做统计，只回答"这一次到底慢在哪"。
 *
 * 压测连续几次都比预期慢一个数量级，而单测全部通过——说明问题只在
 * 真实浏览器环境里出现。与其继续猜，不如把一次导航拆成可观测的阶段。
 */
import path from 'node:path';
import os from 'node:os';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[probe] ${e}: ${String(r?.message ?? r).slice(0, 160)}`));
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const t = () => Math.round(performance.now());
const marks = [];
let markStart = t();
const mark = label => {
  const now = t();
  marks.push({ label, ms: now - markStart, at: now });
  markStart = now;
};

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
console.log(`provider: ${selected?.name ?? 'none'}`);

markStart = t();
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
mark('connect');

const page = session.page;

// 1. 连续 evaluate，对比"裸调用"与 evaluateWhenReady 的差距。
//    这是本次诊断的核心：裸调用每次白等满 1 秒超时。
for (let i = 0; i < 3; i += 1) {
  await page.evaluate('1+1')
    .then(() => mark(`raw evaluate#${i + 1}`), e => mark(`raw evaluate#${i + 1} FAILED: ${String(e?.message).slice(0, 60)}`));
}
for (let i = 0; i < 2; i += 1) {
  await evaluateWhenReady(() => page.evaluate('1+1'))
    .then(() => mark(`wrapped evaluate#${i + 1}`), e => mark(`wrapped evaluate#${i + 1} FAILED: ${String(e?.message).slice(0, 60)}`));
}

// 2. 一次完整 goto
await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 45_000 })
  .then(() => mark('goto /tasks'), e => mark(`goto FAILED: ${String(e?.message).slice(0, 80)}`));

// 3. goto 之后的状态读取
await page.evaluate(`JSON.stringify({ url: location.href, ready: document.readyState, len: document.body.innerText.length })`)
  .then(v => { mark('post-evaluate'); console.log('  页面状态: ' + v); },
    e => mark('post-evaluate FAILED: ' + String(e?.message).slice(0, 60)));

// 4. 再 goto 一次，看第二次是否更快（第一次可能包含初始化）
await page.goto(ORIGIN + '/music', { waitUntil: 'domcontentloaded', timeoutMs: 45_000 })
  .then(() => mark('goto /music'), e => mark(`goto2 FAILED: ${String(e?.message).slice(0, 80)}`));

console.log('\n阶段耗时：');
for (const m of marks) console.log(`  ${String(m.ms).padStart(7)}ms  ${m.label}`);
const total = marks.reduce((a, b) => a + b.ms, 0);
console.log(`  ${String(total).padStart(7)}ms  合计`);

await session.finish().catch(() => {});
