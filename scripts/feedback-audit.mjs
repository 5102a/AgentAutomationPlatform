/**
 * 交互反馈审计：点击后是否有视觉反馈，能否区分"没反应"和"正在处理"。
 *
 * 这是"交互调优"里最能自动判定的一类：用户点了按钮，如果界面没有任何
 * 变化（没有 loading、没有禁用、没有 toast），他无法判断是操作没生效
 * 还是正在处理——这是最常见的挫败感来源。
 *
 * 做法：对页面上每个可见按钮，点击后 300ms 内检查它（或附近）是否出现
 * 禁用态、loading 类、aria-busy，或者页面是否有 toast/alert 出现。
 *
 * 只在 readonly 模式下跑，且只点"安全"按钮（排除删除、提交、发布类）。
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
const OUT = path.resolve(path.join(HERE, '..', '.local', 'feedback-audit.json'));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

/**
 * 进程级守卫。
 *
 * 底层 CDP 连接在收到扩展错误时会 reject 一个没人 catch 的 Promise
 * （"The Stagehand extension did not respond."），Node 判定为
 * 未处理的拒绝并杀进程。实测脚本必须先活下来才能拿到完整结果。
 *
 * 生产侧的同类守卫在 server.mjs 里；这里是脚本侧的同款保护。
 */
for (const event of ['unhandledRejection', 'uncaughtException']) {
  process.on(event, reason => {
    const message = String(reason?.message ?? reason ?? '').slice(0, 160);
    const expected = /superseded|Target closed|Detached while handling|has been closed|did not respond/i.test(message);
    if (!expected) console.error(`[feedback-audit] ${event}: ${message}`);
  });
}

/** 找出页面上"安全可点"的按钮，并记录点击前后的反馈信号。 */
const COLLECT = `(() => {
  const visible = el => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0 && !el.disabled;
  };
  /**
   * 已经处于选中态的标签不要当作探针。
   *
   * 之前把"全部资产/全部类型/每页数量"报成"点击无反应"，其实它们本来就是当前项——
   * 点击当前标签没有变化是正确行为，不是缺陷。这类误报会让审计结论不可信，
   * 比漏报更糟（会诱导去"修"一个没坏的东西）。
   */
  const alreadyActive = el => {
    if (el.getAttribute('aria-selected') === 'true') return true;
    if (el.getAttribute('aria-checked') === 'true') return true;
    if (el.getAttribute('aria-pressed') === 'true') return true;
    if (el.getAttribute('data-state') === 'active' || el.getAttribute('data-state') === 'checked') return true;
    const cls = String(el.className || '');
    if (/\\b(is-active|active|selected|current)\\b/.test(cls)) return true;
    return false;
  };
  // 排除会改变数据或导航走的按钮
  const UNSAFE = /删除|移除|清空|提交|保存|发布|确认|授权|付款|购买|注销|退出|新建|创建|上传|导入|重置|发行|定稿|不认可|开始|执行|生成|运行|取消任务/;
  const out = [];
  for (const el of document.querySelectorAll('button,[role="button"],[role="tab"],[role="radio"]')) {
    if (!visible(el)) continue;
    if (alreadyActive(el)) continue;
    const label = (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 30);
    if (!label || UNSAFE.test(label)) continue;
    // 只取不产生副作用的：标签页切换、筛选、展开收起、视图切换
    if (!/标签|筛选|展开|收起|查看|切换|全部|列表|详情|更多|上一|下一|第|页|排序|密度|皮肤|模式/.test(label)) continue;
    el.setAttribute('data-aap-feedback-probe', '1');
    out.push({ label, tag: el.tagName.toLowerCase() });
  }
  return JSON.stringify(out.slice(0, 6));
})()`;

/** 点击后检查有没有任何反馈信号。 */
const CHECK = `(() => {
  const el = document.querySelector('[data-aap-feedback-probe="1"]');
  const disabled = el ? Boolean(el.disabled || el.getAttribute('aria-disabled') === 'true') : false;
  const busy = el ? Boolean(el.getAttribute('aria-busy') === 'true'
    || /loading|busy|spin/i.test(String(el.className))) : false;
  const spinner = document.querySelectorAll('[class*="spinner"],[class*="loading"],[role="progressbar"],[aria-busy="true"]').length > 0;
  const toast = document.querySelectorAll('[role="alert"],[class*="toast"],[class*="alert"]').length > 0;
  /**
   * 下拉菜单/弹层也是合法反馈。
   *
   * "切换皮肤""切换深浅模式""更多操作"这类控件点下去不该直接改页面，
   * 而是先展开菜单。只盯着 disabled/spinner/toast 会把"菜单正常展开了"
   * 误报成"点击无反应"——这是审计脚本自己的漏判，不是产品缺陷。
   */
  const menuOpen = el ? Boolean(el.getAttribute('aria-expanded') === 'true'
    || el.getAttribute('aria-haspopup') && document.querySelector('[role="menu"],[role="listbox"],[role="dialog"]'))
    : false;
  const expanded = el ? el.getAttribute('aria-expanded') === 'true' : false;
  const popup = document.querySelectorAll('[role="menu"],[role="listbox"],[role="dialog"],[data-state="open"]').length;
  return JSON.stringify({ disabled, busy, spinner, toast, menuOpen, expanded, popup });
})()`;

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

async function runRoute(route) {
  await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
  await sleep(1500);

  const raw = await page.evaluate(COLLECT).catch(() => null);
  let probes = [];
  try { probes = typeof raw === 'string' ? JSON.parse(raw) : (raw ?? []); } catch { probes = []; }

  for (const probe of probes) {
    // 点击前快照：URL + 文本长度 + DOM 节点数。
    // 只看文本长度会漏掉"内容相同但视图切换了"（例如切到空列表）；
    // 加上 URL 能覆盖"点击导致路由跳转"这一大类反馈。
    const before = await page.evaluate(`(() => ({
      url: location.href,
      len: document.body.innerText.length,
      nodes: document.querySelectorAll('*').length,
    }))()`).catch(() => null);
    if (!before) break;

    await page.evaluate(`(() => {
      const el = [...document.querySelectorAll('button,[role="button"]')]
        .find(b => (b.getAttribute('aria-label') || b.textContent || '').trim().startsWith(${JSON.stringify(probe.label)}));
      el?.click();
    })()`).catch(() => {});

    // 采样多个时间点：有些反馈是异步的（300ms 时还没出现，1500ms 才到）。
    // 只采一个点会把"慢反馈"误判成"无反馈"。
    let feedback = null;
    let after = null;
    for (const wait of [300, 700, 1000]) {
      await sleep(wait);
      const rawCheck = await page.evaluate(CHECK).catch(() => null);
      const cur = await page.evaluate(`(() => ({
        url: location.href,
        len: document.body.innerText.length,
        nodes: document.querySelectorAll('*').length,
      }))()`).catch(() => null);
      let fb = null;
      try { fb = typeof rawCheck === 'string' ? JSON.parse(rawCheck) : rawCheck; } catch { fb = null; }
      if (fb) feedback = fb;
      if (cur) after = cur;
      // 已经拿到反馈信号就不必再等
      if (fb?.disabled || fb?.busy || fb?.spinner || fb?.toast || fb?.expanded || fb?.popup > 0) break;
      if (cur && (cur.url !== before.url || Math.abs(cur.len - before.len) > 20)) break;
    }

    const navigated = Boolean(after && after.url !== before.url);
    const contentChanged = Boolean(after && (
      navigated
      || Math.abs(after.len - before.len) > 20
      // 节点数变化超过 5% 也算视图变了：筛选/切换视图常常保持文本长度但重排内容
      || Math.abs(after.nodes - before.nodes) > before.nodes * 0.05
    ));
    const anyFeedback = Boolean(
      feedback?.disabled || feedback?.busy || feedback?.spinner || feedback?.toast
      || feedback?.expanded || feedback?.popup > 0,
    );
    rows.push({ route, label: probe.label, anyFeedback, contentChanged, navigated, feedback, before, after });
    console.log(`${route.padEnd(11)} ${probe.label.padEnd(22)} 反馈=${anyFeedback ? 'Y' : 'N'} 变化=${contentChanged ? 'Y' : 'N'}${navigated ? ' 跳转=Y' : ''}`);
    // 点击可能已经跳走到别的页面，回到本路由继续下一个探针
    const now = await page.evaluate('location.href').catch(() => null);
    if (now && !now.startsWith(ORIGIN + route)) {
      await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 }).catch(() => {});
      await sleep(800);
    }
    await sleep(300);
  }
}

const ROUTES = ['/tasks', '/assets', '/library', '/music', '/design', '/settings'];
const rows = [];

for (const route of ROUTES) {
  await runRoute(route).catch(error => {
    console.log(`${route.padEnd(11)} 中断: ${String(error?.message ?? error).slice(0, 80)}`);
  });
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));
const silent = rows.filter(r => !r.anyFeedback && !r.contentChanged);
console.log(`\n${rows.length} 次点击 · ${silent.length} 次既无反馈也无内容变化`);
for (const s of silent) console.log(`  无反馈: ${s.route} ${s.label}`);
console.log(`report -> ${OUT}`);
await session.finish().catch(() => {});
