/**
 * 最小并发验证：能否同时建立 N 个独立任务并各自导航。
 *
 * 3 个 worker 的并发压测 45 秒一次都没完成。先排除"是不是并发根本建不起来"，
 * 再看是建立慢还是导航慢。每一步都打印，避免"零进度"看不出卡在哪里。
 */
import path from 'node:path';
import os from 'node:os';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 160);
    console.error(`[mc] ${e}: ${m}`);
  });
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const N = Number(process.argv[2] ?? 2);

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
console.log(`provider=${selected?.name} 并发=${N}`);

const t0 = Date.now();
const sessions = await Promise.allSettled(
  Array.from({ length: N }, (_, i) =>
    connectStagehandNative({ ...selected, configFile: CONFIG })
      .then(s => { console.log(`  task${i} connected @${Date.now() - t0}ms`); return s; })
      .catch(e => { console.log(`  task${i} FAILED @${Date.now() - t0}ms: ${String(e?.message).slice(0, 80)}`); throw e; }),
  ),
);
console.log(`连接阶段 ${Date.now() - t0}ms: ${sessions.filter(s => s.status === 'fulfilled').length}/${N} 成功`);

const live = sessions.filter(s => s.status === 'fulfilled').map(s => s.value);
if (!live.length) { console.log('没有可用任务，退出'); process.exit(1); }

// 同时导航
const tNav = Date.now();
await Promise.all(live.map(async (s, i) => {
  const n0 = Date.now();
  try {
    await s.page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 });
    console.log(`  task${i} goto ok ${Date.now() - n0}ms`);
  } catch (e) {
    console.log(`  task${i} goto FAIL ${Date.now() - n0}ms: ${String(e?.message).slice(0, 70)}`);
  }
}));
console.log(`并行导航阶段 ${Date.now() - tNav}ms`);

// 同时求值
const tEval = Date.now();
await Promise.all(live.map(async (s, i) => {
  const e0 = Date.now();
  try {
    const v = await s.page.evaluate('document.body.innerText.length');
    console.log(`  task${i} evaluate ok ${Date.now() - e0}ms len=${v}`);
  } catch (e) {
    console.log(`  task${i} evaluate FAIL ${Date.now() - e0}ms: ${String(e?.message).slice(0, 70)}`);
  }
}));
console.log(`并行求值阶段 ${Date.now() - tEval}ms`);

await Promise.all(live.map(s => s.finish().catch(() => {})));
console.log(`总计 ${Date.now() - t0}ms`);
