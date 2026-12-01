/**
 * 用 AAP Browser use 的原生连接对任意站点做确定性 DOM 巡检，输出可对照的 JSON 报告。
 *
 * 只读：只导航、读布局度量，不写 DOM、不发业务写请求。
 * 诊断的都是自动化能给出确定结论的问题（横向溢出、点击目标过小、
 * 过小字号、缺 alt、缺 landmark、页面空白），不涉及主观审美。
 *
 * 用法：
 *   node scripts/dom-audit.mjs --origin http://127.0.0.1:5174 \
 *     [--routes home,projects,tasks] [--out .local/dom-audit.json] [--config <browser local.json>]
 *
 * 路由写法：`home` 表示根路径，其余写成不带前导斜杠的名字（`projects`）或完整路径（`/projects` 亦可）。
 * 这样在 Git Bash 下不会被 MSYS 的路径转换把 `/` 改写成 `C:/Program Files/Git/`。
 *
 * 不传 --routes 时使用 ACP 站点的 20 个已知路由。
 * 前置：目标站点已启动，且本机已配置可用的 Chrome Profile。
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
const DEFAULT_ROUTES = [
  '/', '/canvases', '/assets', '/library', '/subjects', '/singers',
  '/skills', '/planning', '/productions', '/music', '/evaluations',
  '/images', '/prompts', '/screenwriting', '/videos', '/tasks', '/trash',
  '/workflows', '/settings', '/design',
];

const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const ROUTES = (argOf('--routes', '') || DEFAULT_ROUTES.join(','))
  .split(',')
  .map(raw => normalizeRoute(raw))
  .filter(Boolean);
const OUT_FILE = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'dom-audit.json')));
const CONFIG_FILE = path.resolve(argOf('--config', path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json')));
const MIN_TEXT = Number.parseInt(argOf('--min-text', '80'), 10) || 0;

/**
 * 抽查路由的期望。
 *
 * `heading`：首个标题必须包含的关键词。SPA 对未知路径会静默回退到首页，
 *   只看 HTTP 200 或「页面有内容」会把回退当成通过——假绿比红灯更危险。
 * `canonical`：该路由会被应用有意重定向到的路径。ACP 的 /subjects 与 /singers
 *   共用资产库分区，AssetCatalog 在挂载时把地址改写成 /library?category=…，
 *   所以这里记录规范化后的路径，而不是报错。
 */
const EXPECT = {
  '/': { heading: '总览' },
  '/canvases': { heading: '画布' },
  '/assets': { heading: '素材' },
  '/library': { heading: '资产库' },
  '/subjects': { heading: '资产库', canonical: '/library' },
  '/singers': { heading: '资产库', canonical: '/library' },
  '/skills': { heading: '技能' },
  '/planning': { heading: '创作策划' },
  '/productions': { heading: '漫剧与 MV' },
  '/music': { heading: '音乐' },
  '/evaluations': { heading: '评测' },
  '/images': { heading: '图片' },
  '/prompts': { heading: '提示' },
  '/screenwriting': { heading: '编剧' },
  '/videos': { heading: '视频' },
  '/tasks': { heading: '任务' },
  '/trash': { heading: '回收' },
  '/workflows': { heading: '工作流' },
  '/settings': { heading: '设置' },
  '/design': { heading: '组件库' },
};

/**
 * 把命令行里的路由写法归一成以 `/` 开头的路径。
 *
 * 为什么要做：Git Bash 的 MSYS 路径转换会把裸的 `/` 改写成
 * `C:/Program Files/Git/`，导致 CDP 报 "Cannot navigate to invalid URL"。
 * 同时接受 `home`、`projects`、`/projects` 三种写法，让命令在任一端都能照抄。
 */
function normalizeRoute(raw) {
  const trimmed = String(raw ?? '').trim();
  if (!trimmed || trimmed === 'home' || trimmed === '/') return '/';
  // MSYS 已经改写过的路径：还原成站点相对路径
  const msys = /^[A-Za-z]:[\\/]Program Files[\\/]Git[\\/]?(.*)$/.exec(trimmed);
  const rest = msys ? (msys[1] ?? '') : trimmed;
  if (!rest || rest === '.' ) return '/';
  return '/' + rest.replace(/^\/+/, '').replace(/\/+$/, '');
}

/**
 * 页面内执行的度量脚本。必须自包含（在浏览器上下文里求值），
 * 所以不能引用任何 Node 侧变量。
 */
const AUDIT = `(() => {
  const doc = document.documentElement;
  const rect = el => { const r = el.getBoundingClientRect(); return { w: Math.round(r.width), h: Math.round(r.height) }; };
  // 只把"用户真的看得见、点得着"的元素纳入度量。
  // 1x1 的 <input type="file"> 是隐藏上传控件的标准做法（由可见按钮触发），
  // 把它算成"点击目标过小"会让审计报出一堆假阳性，真正的问题反而被淹没。
  const visible = el => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) return false;
    // 通过 clip / 1px 定位藏起来的元素同样不算
    if (/rect\(0px, 0px, 0px, 0px\)/.test(st.clip)) return false;
    if (st.clipPath && /inset\(50%\)/.test(st.clipPath)) return false;
    if (el.getAttribute('aria-hidden') === 'true') return false;
    if (el.getAttribute('tabindex') === '-1' && el.tagName === 'INPUT' && el.type === 'file') return false;
    return true;
  };
  const smallTargets = [];
  const tinyText = [];
  for (const el of document.querySelectorAll('button,a,[role=button],input,select,textarea')) {
    if (!visible(el)) continue;
    const r = rect(el);
    const label = (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 36);
    if (r.w < 24 || r.h < 24) smallTargets.push({ tag: el.tagName.toLowerCase(), label, w: r.w, h: r.h });
    const fs = parseFloat(getComputedStyle(el).fontSize);
    if (fs > 0 && fs < 11) tinyText.push({ label, fontSize: fs });
  }
  const imgs = [...document.querySelectorAll('img')];
  const headings = [...document.querySelectorAll('h1,h2,h3')].map(h => h.tagName + ':' + (h.textContent || '').trim().slice(0, 28));
  return {
    title: document.title.slice(0, 80),
    skin: doc.getAttribute('data-skin'),
    appearance: doc.getAttribute('data-appearance'),
    scheme: doc.getAttribute('data-color-scheme'),
    overflowX: Math.max(0, doc.scrollWidth - doc.clientWidth),
    viewport: { w: doc.clientWidth, h: doc.clientHeight },
    scrollHeight: doc.scrollHeight,
    bodyTextLen: (document.body.innerText || '').trim().length,
    smallTargets: smallTargets.slice(0, 10),
    tinyText: tinyText.slice(0, 6),
    imgsNoAlt: imgs.filter(i => !i.hasAttribute('alt')).length,
    headingCount: headings.length,
    headings: headings.slice(0, 5),
    hasMain: Boolean(document.querySelector('main,[role=main]')),
    hasFocusVisibleStyle: [...document.styleSheets].some(s => {
      try { return [...s.cssRules].some(r => String(r.cssText || '').includes('focus-visible')); }
      catch { return false; }
    }),
  };
})()`;

const config = await readState(CONFIG_FILE);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG_FILE });
const pages = session.page;
const results = [];

await pages.goto(ORIGIN + '/', { waitUntil: 'domcontentloaded', timeoutMs: 20000 }).catch(() => {});
await sleep(1500);

for (const route of ROUTES) {
  const started = Date.now();
  let attempt = 0;
  for (;;) {
    attempt += 1;
    try {
      await pages.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 20000 });

      // 必须轮询等到页面真的渲染出内容，而不是固定 sleep。
      // Vite dev server 冷编译一个分区要好几秒，固定 900ms 会测到一个
      // 只有加载骨架的空壳，于是报出"页面空白"——假红；测得太早而恰好
      // 有标题时又会漏掉真正的问题——假绿。两种都会让结论不可信。
      //
      // 就绪判据：正文达到阈值 **且** 已经出现分级标题。
      // 只看正文长度不够——加载骨架本身就有约 200 个字，
      // 阈值定低了会把"还没渲染"误判成"已就绪"。
      let audit = null;
      const MIN_TEXT = 40;
      const ready = a => (a?.bodyTextLen ?? 0) >= MIN_TEXT && (a?.headingCount ?? 0) > 0;
      for (let warm = 0; warm < 15; warm += 1) {
        audit = await pages.evaluate(AUDIT).catch(() =>
          pages.sendCDP('Runtime.evaluate', { expression: AUDIT, returnByValue: true })
            .then(reply => reply?.result?.value ?? null));
        if (ready(audit)) break;
        await sleep(400);
      }
      // 路由校验：显式声明了期望时，标题不符或非预期重定向都视为失败，
      // 否则「路由回退到首页」会被当成巡检通过（这是本脚本最容易给出假绿的地方）。
      const actualUrl = await pages.evaluate('location.pathname').catch(() => null);
      const expect = EXPECT[route] ?? {};
      const problems = [];
      const shownHeading = String(audit?.headings?.[0] ?? '');
      if (expect.heading && !shownHeading.includes(expect.heading)) {
        problems.push(`首个标题期望含「${expect.heading}」，实际为「${shownHeading || '(无)'}」`);
      }
      const redirected = Boolean(actualUrl && actualUrl !== route);
      if (redirected && actualUrl !== expect.canonical) problems.push(`重定向到 ${actualUrl}`);
      if (audit && (audit.bodyTextLen ?? 0) < MIN_TEXT) problems.push(`正文过短（${audit.bodyTextLen} 字），页面疑似空白`);
      if (problems.length) {
        results.push({ route, ok: false, ms: Date.now() - started, attempts: attempt, audit, problems });
        console.log(`${route.padEnd(22)} FAIL ${problems.join('；')}`);
        break;
      }
      results.push({ route, ok: true, ms: Date.now() - started, attempts: attempt, audit, canonical: redirected ? actualUrl : undefined });
      const note = redirected ? `  ->${actualUrl}` : '';
      console.log(`${route.padEnd(22)} ok  ${String(Date.now() - started).padStart(5)}ms  try=${attempt}  skin=${audit?.skin ?? '?'}  overflowX=${audit?.overflowX ?? '?'}  text=${audit?.bodyTextLen ?? '?'}${note}`);
      break;
    } catch (error) {
      const message = String(error?.message ?? error);
      const transient = /did not respond|Extension disconnected|timeout|Target closed/i.test(message);
      if (!transient || attempt >= 3) {
        results.push({ route, ok: false, ms: Date.now() - started, attempts: attempt, error: message.slice(0, 160) });
        console.log(`${route.padEnd(22)} FAIL ${message.slice(0, 100)}`);
        break;
      }
      console.log(`${route.padEnd(22)} retry ${attempt} (${message.slice(0, 60)})`);
      await sleep(1200);
    }
  }
}

await fs.mkdir(path.dirname(OUT_FILE), { recursive: true });
await fs.writeFile(OUT_FILE, JSON.stringify(results, null, 2));
const passed = results.filter(r => r.ok).length;
console.log(`\n${passed}/${results.length} 路由巡检通过 · report -> ${OUT_FILE}`);
await session.finish().catch(() => {});
process.exit(passed === results.length ? 0 : 1);
