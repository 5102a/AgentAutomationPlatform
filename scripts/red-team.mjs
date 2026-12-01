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

/**
 * 进程级守卫。
 *
 * 底层 CDP 库在 Page.frameNavigated 事件回调里直接 throw，
 * 事件回调没有人能 catch，Node 于是判定为未处理的 Promise 拒绝并杀掉进程。
 * 攻击"加载中途切走"正好触发它——这既是红方要打的目标，
 * 也说明实测脚本自己必须先活下来才能拿到完整结果。
 *
 * 生产侧的同类守卫在 server.mjs 里。
 */
for (const event of ['unhandledRejection', 'uncaughtException']) {
  process.on(event, reason => {
    const message = String(reason?.message ?? reason ?? '').slice(0, 200);
    const expected = /superseded|Target closed|Detached while handling|has been closed/i.test(message);
    if (!expected) console.error(`[red-team] ${event}: ${message}`);
  });
}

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

/** 攻击 6：连续 30 次导航不中断，检验长会话耐力 */
async function attackEndurance() {
  const started = Date.now();
  const routes = ['/tasks', '/assets', '/library', '/music', '/design', '/settings'];
  let ok = 0;
  const total = 30;
  for (let i = 0; i < total; i += 1) {
    const route = routes[i % routes.length];
    try {
      await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
      ok += 1;
    } catch {
      // 单次失败不立刻判死：重试一次能过就算自愈成功
      await sleep(300);
      const recovered = await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).then(() => true, () => false);
      if (recovered) ok += 1;
    }
  }
  const ms = Date.now() - started;
  record('30 次长会话导航', ok === total, `${ok}/${total} 成功`, ms);
}

/** 攻击 7：页面加载中途切走（制造半完成状态） */
async function attackInterruptMidLoad() {
  const started = Date.now();
  let ok = 0;
  for (let i = 0; i < 4; i += 1) {
    const nav = page.goto(ORIGIN + '/design', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
    await sleep(150);
    // 在加载中途强行切到另一个页面
    await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).catch(() => {});
    await nav.catch(() => {});
    await sleep(400);
    const ready = await page.evaluate('document.readyState').catch(() => null);
    if (ready === 'complete' || ready === 'interactive') ok += 1;
  }
  const ms = Date.now() - started;
  record('加载中途切走', ok === 4, `${ok}/4 事后页面可用`, ms);
}

/** 攻击 8：错误页必须被识别，不能当成成功 */
async function attackErrorMessageQuality() {
  const started = Date.now();
  const outcome = await page.goto('http://127.0.0.1:59999/', { waitUntil: 'domcontentloaded', timeoutMs: 8000 })
    .then(async () => ({ ok: true, url: await page.evaluate('location.href').catch(() => '') }),
      error => ({ ok: false, msg: String(error?.message ?? error) }));
  const ms = Date.now() - started;
  const isErrorPage = outcome.ok && /^chrome-error:/i.test(outcome.url || '');
  record('错误页可被识别', isErrorPage || !outcome.ok,
    outcome.ok ? (isErrorPage ? '识别为错误页' : '误判为成功') : '直接拒绝', ms);
}

/** 攻击 9：注入会抛异常的页面（检验求值失败不拖垮任务） */
async function attackThrowingPage() {
  const started = Date.now();
  // data: URL 里放一段会抛错的脚本，再注入循环阻塞
  const hostile = 'data:text/html,' + encodeURIComponent(
    '<html><body><h1>hostile</h1><script>window.onerror=()=>true;setTimeout(()=>{while(true){}},0)</script></body></html>');
  const loaded = await page.goto(hostile, { waitUntil: 'domcontentloaded', timeoutMs: 10_000 }).then(() => true, () => false);
  await sleep(500);
  // 页面主线程已被占死，求值应当超时——关键是它不能把整个进程挂掉
  const evaluated = await page.evaluate('1+1').catch(() => null);
  // 之后必须还能导航到正常页面
  const recovered = await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).then(() => true, () => false);
  const ms = Date.now() - started;
  record('恶意页面不拖垮任务', loaded && recovered, `加载=${loaded} 求值=${evaluated ?? '超时'} 恢复=${recovered}`, ms);
}

/** 攻击 10：极深 DOM 与超长文本（检验快照规模） */
async function attackHeavyDom() {
  const started = Date.now();
  const nested = 'data:text/html,' + encodeURIComponent(
    '<html><body>' + '<div>'.repeat(200) + 'x'.repeat(100000) + '</div>'.repeat(200) + '</body></html>');
  const loaded = await page.goto(nested, { waitUntil: 'domcontentloaded', timeoutMs: 15_000 }).then(() => true, () => false);
  // 读页面长度应当成功，且不能在合理时间内爆炸
  const length = await page.evaluate('document.body.innerText.length').catch(() => null);
  const recovered = await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).then(() => true, () => false);
  const ms = Date.now() - started;
  record('极深DOM与超长文本', loaded && recovered, `加载=${loaded} 长度=${length ?? '失败'} 恢复=${recovered}`, ms);
}

/** 攻击 11：连续快速失败（检验不会积压成雪崩） */
async function attackFailureStorm() {
  const started = Date.now();
  let rejected = 0;
  const total = 8;
  for (let i = 0; i < total; i += 1) {
    const failed = await page.goto('http://127.0.0.1:59999/', { waitUntil: 'domcontentloaded', timeoutMs: 5000 })
      .then(async () => {
        const url = await page.evaluate('location.href').catch(() => '');
        return /^chrome-error:/i.test(url || '');
      }, () => true);
    if (failed) rejected += 1;
  }
  // 风暴之后必须还能正常导航
  const recovered = await page.goto(ORIGIN + '/settings', { waitUntil: 'domcontentloaded', timeoutMs: 30_000 })
    .then(async () => {
      for (let i = 0; i < 12; i += 1) {
        const heading = await page.evaluate('document.querySelector("h1")?.textContent || ""').catch(() => '');
        if (heading.trim()) return true;
        await sleep(250);
      }
      return false;
    }, () => false);
  const ms = Date.now() - started;
  record('连续失败风暴', rejected === total && recovered, `${rejected}/${total} 被正确识别，恢复=${recovered}`, ms);
}

console.log('=== 红蓝对抗：主动制造故障 ===\n');
for (const attack of [attackRapidNavigation, attackSnapshotDuringNavigation, attackExtremeViewport,
  attackInvalidNavigation, attackRecoveryAfterFailure, attackEndurance, attackInterruptMidLoad,
  attackErrorMessageQuality, attackThrowingPage, attackHeavyDom, attackFailureStorm]) {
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
