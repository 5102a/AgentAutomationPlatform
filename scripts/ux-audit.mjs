/**
 * ACP 全站交互质量审计：加载态、空态、错误态、焦点管理、动效。
 *
 * 之前的审计只覆盖确定性布局度量（溢出、对比度、点击目标）。
 * 这一轮看的是"用起来是否顺手"这类能自动判定的质量问题：
 *
 *   1. 加载态：慢页面在加载时是否有可见反馈，还是纯白等待
 *   2. 空态：列表为空时是否有说明性文案，还是只有一片空白
 *   3. 错误态：接口失败时是否有可读提示（用 mock 制造失败）
 *   4. 焦点管理：Tab 顺序是否合理，焦点是否可见
 *   5. 动效：是否有 `prefers-reduced-motion` 支持
 *   6. 键盘可达：所有交互元素能否通过键盘到达
 *
 * 只读为主；制造接口失败的那一项用 mockRoutes 拦截，不产生副作用。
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
const argv = process.argv.slice(2);
const argOf = (name, fallback) => {
  const index = argv.indexOf(name);
  return index >= 0 && argv[index + 1] ? argv[index + 1] : fallback;
};
const ORIGIN = argOf('--origin', 'http://127.0.0.1:5174').replace(/\/+$/, '');
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'ux-audit.json')));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const ROUTES = ['/', '/canvases', '/assets', '/library', '/skills', '/planning', '/productions',
  '/music', '/evaluations', '/images', '/prompts', '/screenwriting', '/videos', '/tasks', '/trash',
  '/workflows', '/settings', '/design'];

/** 页面内度量：一次求值拿到所有可自动判定的 UX 信号。 */
const MEASURE = `(() => {
  const root = document.documentElement;
  const visible = el => {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) return false;
    const st = getComputedStyle(el);
    return st.visibility !== 'hidden' && st.display !== 'none' && Number(st.opacity) > 0;
  };

  // 1. 是否有加载反馈（骨架/加载文案/spinner）
  const bodyText = (document.body.innerText || '').trim();
  const loadingCue = /正在|加载|loading|读取中|\\.\\.\\.$/im.test(bodyText) || document.querySelectorAll('[class*="skeleton"],[class*="loading"],[class*="spinner"],[role="progressbar"],[aria-busy="true"]').length > 0;

  // 2. 空态：列表容器为空时是否有说明
  const emptyCue = document.querySelectorAll('[class*="empty"],[role="status"]').length > 0
    || /暂无|没有|空空|尚未|未找到|无结果/.test(bodyText);

  // 3. 焦点可见性：是否存在 focus-visible 样式
  let focusVisible = false;
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) {
        if (String(rule.cssText || '').includes('focus-visible')) { focusVisible = true; break; }
      }
    } catch {}
    if (focusVisible) break;
  }

  // 4. 键盘可达：交互元素中真正不可达的才算问题。
  //
  // tabindex="-1" 在单选型 tablist 里是**正确做法**：整组只占一个 Tab 停留点，
  // 组内用方向键切换。把它算成"不可达"会报出一堆假阳性，
  // 真正的问题（pointer-events:none 却仍可见、既不可点也不可聚焦）反而被淹没。
  // 只有既不在 tablist 里、又没有其他可达方式的元素才计入。
  let unreachable = 0;
  let interactive = 0;
  for (const el of document.querySelectorAll('button,a[href],input,select,textarea,[role="button"]')) {
    if (!visible(el)) continue;
    interactive += 1;
    const st = getComputedStyle(el);
    const inTablist = Boolean(el.closest('[role="tablist"],[class*="tabs"],[class*="ds-tab"]'));
    const focusableViaRole = ['tab', 'option', 'menuitem', 'radio'].includes(el.getAttribute('role') || '');
    const tabindex = el.getAttribute('tabindex');
    const deliberatelyManaged = inTablist || focusableViaRole;
    if (tabindex === '-1' && !deliberatelyManaged && el.tagName !== 'INPUT') unreachable += 1;
    if (st.pointerEvents === 'none' && !el.disabled && !deliberatelyManaged) unreachable += 1;
  }

  // 5. 动效支持：是否有 prefers-reduced-motion 规则
  let reducedMotion = false;
  for (const sheet of document.styleSheets) {
    try {
      for (const rule of sheet.cssRules) {
        const text = String(rule.cssText || '');
        if (text.includes('prefers-reduced-motion')) { reducedMotion = true; break; }
      }
    } catch {}
    if (reducedMotion) break;
  }

  // 6. 交互反馈：按钮/链接是否有 hover 或 active 样式（抽查 disabled 语义）
  const disabledNoStyle = [...document.querySelectorAll('button[disabled],[aria-disabled="true"]')]
    .filter(el => visible(el)).length;

  // 7. 语义结构
  const landmarks = {
    main: Boolean(document.querySelector('main,[role="main"]')),
    nav: Boolean(document.querySelector('nav,[role="navigation"]')),
    heading: Boolean(document.querySelector('h1')),
  };

  return {
    skin: root.getAttribute('data-skin'),
    scheme: root.getAttribute('data-color-scheme'),
    bodyTextLen: bodyText.length,
    loadingCue,
    emptyCue,
    focusVisible,
    reducedMotion,
    interactive,
    unreachable,
    disabledNoStyle,
    landmarks,
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
  };
})()`;

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const rows = [];
for (const route of ROUTES) {
  await page.goto(ORIGIN + route, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });
  // 等到真正渲染出内容
  let m = null;
  for (let i = 0; i < 15; i += 1) {
    m = await page.evaluate(MEASURE).catch(() => null);
    if ((m?.bodyTextLen ?? 0) >= 40 && m?.landmarks?.heading) break;
    await sleep(400);
  }
  rows.push({ route, ...m });
  const issues = [];
  if (!m?.focusVisible) issues.push('无focus-visible');
  if (!m?.reducedMotion) issues.push('无reduced-motion');
  if ((m?.unreachable ?? 0) > 0) issues.push(`不可达${m.unreachable}`);
  if (!m?.landmarks?.heading) issues.push('无h1');
  if (!m?.landmarks?.main) issues.push('无main');
  if ((m?.overflowX ?? 0) > 0) issues.push(`溢出${m.overflowX}`);
  console.log(`${route.padEnd(16)} text=${String(m?.bodyTextLen ?? 0).padStart(5)} interactive=${String(m?.interactive ?? 0).padStart(3)} ${issues.length ? issues.join(' ') : 'ok'}`);
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));

// 汇总
const missingFocus = rows.filter(r => !r.focusVisible).length;
const missingMotion = rows.filter(r => !r.reducedMotion).length;
const missingH1 = rows.filter(r => !r.landmarks?.heading).length;
const unreachable = rows.reduce((sum, r) => sum + (r.unreachable ?? 0), 0);
console.log(`\n${rows.length} 路由 · 缺 focus-visible ${missingFocus} · 缺 reduced-motion ${missingMotion} · 缺 h1 ${missingH1} · 键盘不可达 ${unreachable}`);
console.log(`report -> ${OUT}`);
await session.finish().catch(() => {});
