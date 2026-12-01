/**
 * Service Worker 冷启动实验：空闲多久之后，下一条命令要等多久。
 *
 * 压测里发现一条极其整齐的规律——慢的导航耗时几乎等于它距上一条命令的间隔：
 *   26838ms 耗时 ← 27s 间隔
 *   15852ms 耗时 ← 16s 间隔
 *   53058ms 耗时 ← 53s 间隔
 * 这不是"页面加载慢"，而是"命令到达时没人接"。
 *
 * 如果这个实验复现出同样的斜率，就说明是 MV3 Service Worker 被回收后冷启动，
 * 那么 keepalive 的间隔就是关键参数。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[sw] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

// 先热身，确保有已建立的会话
await page.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 }).catch(() => {});

const idles = [0, 5, 10, 20, 30, 45];
console.log('空闲秒数 → 下一条命令耗时\n');
for (const idle of idles) {
  if (idle > 0) {
    console.log(`  ...空闲 ${idle}s...`);
    await sleep(idle * 1000);
  }
  const t0 = Date.now();
  let ok = false, err = null;
  try {
    await page.evaluate('1+1');
    ok = true;
  } catch (e) {
    err = String(e?.message ?? e).slice(0, 60);
  }
  console.log(`  idle=${String(idle).padStart(2)}s  →  ${String(Date.now() - t0).padStart(6)}ms  ${ok ? 'ok' : 'ERR ' + err}`);
}

// 再测连续命令（无空闲）作为对照
console.log('\n连续命令（无空闲）：');
for (let i = 0; i < 5; i += 1) {
  const t0 = Date.now();
  await page.evaluate('1+1').catch(() => {});
  console.log(`  #${i + 1}  ${Date.now() - t0}ms`);
}

await session.finish().catch(() => {});
