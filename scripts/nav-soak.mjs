/**
 * 对 ACP 关键重页面做多轮导航计时，量化"假超时"是否真的消失。
 *
 * 只导航、只读标题，不写任何东西。每轮记录成功/失败、耗时、失败签名，
 * 目的是拿到"同一组页面在修复前后的失败次数"这一可对照的证据，
 * 而不是凭一两次跑通的印象下结论。
 *
 * 用法：node scripts/nav-soak.mjs [--rounds 6] [--routes planning,screenwriting,videos]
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
const ROUNDS = Number.parseInt(argOf('--rounds', '6'), 10) || 6;
const ROUTES = (argOf('--routes', 'planning,screenwriting,videos,music,design'))
  .split(',').map(r => '/' + r.trim().replace(/^\/+/, '')).filter(r => r !== '/');
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'nav-soak.json')));
const CONFIG = path.resolve(argOf('--config', path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json')));

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const pages = session.page;

const results = [];
let failures = 0;
let attempts = 0;

for (let round = 1; round <= ROUNDS; round += 1) {
  for (const route of ROUTES) {
    attempts += 1;
    const started = Date.now();
    try {
      await pages.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 20_000 });
      const title = await pages.evaluate('document.title').catch(() => '');
      const ms = Date.now() - started;
      results.push({ round, route, ok: true, ms });
      console.log(`r${round} ${route.padEnd(16)} ok   ${String(ms).padStart(6)}ms  ${String(title).slice(0, 24)}`);
    } catch (error) {
      failures += 1;
      const message = String(error?.message ?? error).slice(0, 120);
      results.push({ round, route, ok: false, ms: Date.now() - started, error: message });
      console.log(`r${round} ${route.padEnd(16)} FAIL ${String(Date.now() - started).padStart(6)}ms  ${message}`);
    }
    await sleep(300);
  }
}

const ok = results.filter(r => r.ok);
const durations = ok.map(r => r.ms).sort((a, b) => a - b);
const pct = p => durations[Math.min(durations.length - 1, Math.floor(durations.length * p))] ?? null;

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify({ origin: ORIGIN, rounds: ROUNDS, routes: ROUTES, attempts, failures, results }, null, 2));

console.log(`\n${attempts - failures}/${attempts} 成功，失败 ${failures}`);
if (durations.length) {
  console.log(`耗时 median=${pct(0.5)}ms p90=${pct(0.9)}ms max=${durations.at(-1)}ms`);
}
console.log(`report -> ${OUT}`);
await session.finish().catch(() => {});
process.exit(failures === 0 ? 0 : 1);
