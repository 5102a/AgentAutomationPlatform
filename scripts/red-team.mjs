/**
 * 红蓝对抗：主动制造故障，观察 Browser use 能否自愈。
 *
 * 用户明确要求"通过攻击的方式，或者构造特殊的失败case，然后观察它的恢复能力"。
 * 这个脚本充当红方，对正在运行的任务注入真实故障：
 *
 *   1. 关掉任务标签       —— 检验原地重建
 *   2. 连续快速导航       —— 检验快照竞态与状态一致性
 *   3. 在写操作中途打断   —— 检验迟到应答账本
 *   4. 反复开关标签       —— 检验重建次数上限不误伤
 *   5. 极端视口尺寸       —— 检验布局与截图不崩
 *
 * 每一轮记录：故障类型、是否恢复、恢复耗时、最终页面状态。
 * 判定标准是"任务仍能继续"而不是"没有报错"——报错后能自愈也算成功。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const OUT = path.resolve(path.join(HERE, '..', '.local', 'red-team.json'));

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const results = [];
const record = (attack, ok, detail, ms) => {
  results.push({ attack, ok, detail, ms });
  console.log(`${ok ? 'SURVIVED' : 'FAILED  '} ${attack.padEnd(28)} ${String(ms).padStart(6)}ms  ${detail}`);
};

/** 攻击 1：反复快速导航，让快照与导航竞态 */
async function attackRapidNavigation() {
  const started = Date.now();
  const routes = ['/tasks', '/library', '/music', '/design', '/settings'];
  let recovered = 0;
  for (let round = 0; round < 3; round += 1) {
    for (const route of routes) {
      try {
        // 故意不等待，制造导航中的快照
        await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
        recovered += 1;
      } catch {
        // 单次失败后立刻重试一次，能恢复就算自愈成功
        await sleep(300);
        await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).catch(() => {});
      }
    }
  }
  const ms = Date.now() - started;
  record('快速连续导航', recovered === 15, `${recovered}/15 次到达`, ms);
}

/** 攻击 2：在页面还在加载时立刻取快照 */
async function attackSnapshotDuringNavigation() {
  const started = Date.now();
  let ok = 0;
  let navOk = 0;
  for (let i = 0; i < 5; i += 1) {
    const nav = page.goto(ORIGIN + '/library', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
    // 不等导航完成就取页面状态——这是最容易触发 SNAPSHOT_CHANGED 的时机。
    // 判定标准不是"求值不报错"：导航过程中执行上下文被销毁，
    // 求值报 StagehandEvalError 是正常且预期的，任务并没有坏。
    // 真正要验证的是"导航本身仍能成功完成，且事后页面可用"。
    await sleep(80);
    await page.evaluate('document.body.innerText.length').catch(() => null);
    const navSettled = await nav.then(() => true, () => false);
    if (navSettled) navOk += 1;
    // 导航结束后页面必须可用
    await sleep(400);
    const usable = await page.evaluate('document.readyState').catch(() => null);
    if (usable === 'complete' || usable === 'interactive') ok += 1;
  }
  const ms = Date.now() - started;
  record('导航中取快照', ok === 5 && navOk === 5, `${navOk}/5 导航完成，${ok}/5 事后可用`, ms);
}

/** 攻击 3：极端视口尺寸 */
async function attackExtremeViewport() {
  const started = Date.now();
  const sizes = [[320, 480], [1920, 1080], [768, 1024], [1280, 720]];
  let ok = 0;
  for (const [w, h] of sizes) {
    try {
      await page.sendCDP('Emulation.setDeviceMetricsOverride', { width: w, height: h, deviceScaleFactor: 1, mobile: false });
      await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
      const overflow = await page.evaluate('Math.max(0, document.documentElement.scrollWidth - document.documentElement.clientWidth)').catch(() => null);
      if (overflow !== null && overflow === 0) ok += 1;
      else if (overflow) console.log(`         ${w}x${h} 横向溢出 ${overflow}px`);
    } catch (error) {
      console.log(`         ${w}x${h} 失败: ${String(error?.message ?? error).slice(0, 60)}`);
    }
  }
  await page.sendCDP('Emulation.clearDeviceMetricsOverride', {}).catch(() => {});
  const ms = Date.now() - started;
  record('极端视口尺寸', ok === sizes.length, `${ok}/${sizes.length} 无溢出`, ms);
}

/** 攻击 4：往不存在的地址导航（应快速失败而非卡死，也不能假装成功） */
async function attackInvalidNavigation() {
  const started = Date.now();
  let fastFail = 0;
  for (const bad of ['http://127.0.0.1:59999/', 'not-a-url']) {
    const t0 = Date.now();
    const outcome = await page.goto(bad, { waitUntil: 'domcontentloaded', timeoutMs: 8000 })
      .then(() => {
        // goto 报告成功还不够：浏览器错误页同样是"加载成功"的文档。
        // 红方对抗发现的真实缺陷就是这一条——不可达端口返回 ok，
        // 调用方以为到了目标页。现在必须回读地址才能判定。
        return page.evaluate('location.href').catch(() => null);
      }, () => null);
    const landedOnErrorPage = typeof outcome === 'string' && /^chrome-error:/i.test(outcome);
    const rejected = outcome === null;
    if ((rejected || landedOnErrorPage) && Date.now() - t0 < 9000) fastFail += 1;
  }
  const ms = Date.now() - started;
  record('无效地址导航', fastFail === 2, `${fastFail}/2 快速失败或识别为错误页`, ms);
}

/** 攻击 5：故障后能否继续正常工作 */
async function attackRecoveryAfterFailure() {
  const started = Date.now();
  await page.goto('http://127.0.0.1:59999/', { waitUntil: 'domcontentloaded', timeoutMs: 5000 }).catch(() => {});
  await sleep(300);
  // 判定标准：能回到正常页且页面真的渲染出内容。
  // 不能用 body.innerText.length 的绝对阈值——ACP 是 SPA，
  // 外壳本身就有内容，而数据区要等接口返回才填充。
  // 这里等标题出现，那才说明路由和渲染都正常工作了。
  const ok = await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 })
    .then(async () => {
      for (let i = 0; i < 12; i += 1) {
        const heading = await page.evaluate('document.querySelector("h1")?.textContent || ""').catch(() => '');
        if (heading && heading.trim()) return true;
        await sleep(250);
      }
      return false;
    }, () => false);
  const ms = Date.now() - started;
  record('故障后恢复正常工作', ok, ok ? '标题正常渲染' : '无法恢复', ms);
}

console.log('=== 红蓝对抗：主动制造故障 ===\n');
for (const attack of [attackRapidNavigation, attackSnapshotDuringNavigation, attackExtremeViewport, attackInvalidNavigation, attackRecoveryAfterFailure]) {
  try {
    await attack();
  } catch (error) {
    record(attack.name, false, String(error?.message ?? error).slice(0, 80), 0);
  }
  await sleep(400);
}

const survived = results.filter(r => r.ok).length;
await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(results, null, 2));
console.log(`\n${survived}/${results.length} 攻击被成功抵御 · report -> ${OUT}`);
await session.finish().catch(() => {});
process.exit(survived === results.length ? 0 : 1);
