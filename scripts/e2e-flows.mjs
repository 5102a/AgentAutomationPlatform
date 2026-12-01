/**
 * 端到端用户路径验证：走完整的多步操作，而不只是单次点击。
 *
 * 单次点击审计已经 0 问题，但真实使用是"打开列表 → 筛选 → 打开详情 → 返回"。
 * 这类流程最容易出问题：状态残留、返回后丢失筛选、详情关闭后列表不刷新。
 *
 * 全程只做只读操作，不提交任何表单。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { setTimeout as sleep } from 'node:timers/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing, evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 160);
    if (!/superseded|Target closed|Detached while handling|has been closed|did not respond|EXTENSION_TIMEOUT/i.test(m)) {
      console.error(`[e2e] ${e}: ${m}`);
    }
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://127.0.0.1:5174';
const OUT = path.resolve(path.join(HERE, '..', '.local', 'e2e-flows.json'));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

const results = [];
const record = (flow, step, ok, detail) => {
  results.push({ flow, step, ok, detail: String(detail ?? '').slice(0, 200) });
  console.log(`  ${ok ? 'ok  ' : 'FAIL'} ${step}${detail ? ' — ' + String(detail).slice(0, 90) : ''}`);
};

async function goto(route) {
  await navigateWithHealing(page, ORIGIN + route, {
    timeoutMs: 30_000,
    readState: () => page.evaluate(`(() => ({
      currentUrl: location.href,
      readyState: document.readyState,
      bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
      hasMainContent: Boolean(document.querySelector('h1, main')),
    }))()`),
  });
}

/** 等页面出现指定数量的可见元素，返回是否等到。 */
async function waitFor(expr, { timeout = 6000 } = {}) {
  const deadline = Date.now() + timeout;
  while (Date.now() < deadline) {
    const v = await evaluateWhenReady(() => page.evaluate(expr), { retries: 1, delayMs: 80 }).catch(() => null);
    if (v) return v;
    await sleep(150);
  }
  return null;
}

// ---- 流程 1：列表 → 筛选 → 有结果 ----
console.log('流程 1：素材列表筛选');
try {
  await goto('/assets');
  const total = await waitFor('document.querySelectorAll("[role=tab],button").length');
  record('assets', '页面渲染', Boolean(total), `${total} 个可交互元素`);

  const before = await page.evaluate('document.body.innerText.length').catch(() => 0);
  /**
   * ACP 的筛选标签有两种实现（design-system/Tabs.tsx）：
   *   - 面板联动用 Base UI 的 Tab（role="tab" + aria-selected）
   *   - 纯筛选器是一组 Button，选中态用 aria-pressed
   * 只认 role="tab" 会匹配到导航栏而不是筛选器，进而把"点了当前项没变化"
   * 误报成缺陷。这里两种都认，且排除已选中项。
   */
  const clicked = await page.evaluate(`(() => {
    const candidates = [...document.querySelectorAll('[role="tab"],[aria-pressed]')].filter(el => {
      if (el.getAttribute('aria-selected') === 'true') return false;
      if (el.getAttribute('aria-pressed') === 'true') return false;
      return [...el.classList].some(c => /tab|chip|filter/i.test(c)) || el.hasAttribute('aria-pressed');
    });
    if (!candidates.length) return { picked: null, seen: document.querySelectorAll('[role="tab"],[aria-pressed]').length };
    const target = candidates[0];
    target.click();
    return { picked: target.textContent.trim().slice(0, 20), seen: candidates.length };
  })()`).catch(() => ({ picked: null, seen: -1 }));
  record('assets', '切换分类标签', Boolean(clicked?.picked),
    clicked?.picked || `未找到未选中的筛选器（共 ${clicked?.seen ?? '?'} 个候选）`);
  await sleep(800);
  const after = await page.evaluate('document.body.innerText.length').catch(() => 0);
  record('assets', '切换后内容变化', !clicked || after !== before, `${before} → ${after}`);
} catch (error) {
  record('assets', '流程异常', false, error?.message);
}

// ---- 流程 2：打开详情 → 关闭 → 列表仍在 ----
console.log('\n流程 2：打开详情再返回');
try {
  await goto('/library');
  await sleep(600);
  const listLen = await page.evaluate('document.body.innerText.length').catch(() => 0);
  record('library', '列表渲染', listLen > 200, `${listLen} 字符`);

  const opened = await page.evaluate(`(() => {
    const btn = [...document.querySelectorAll('button,[role="button"]')]
      .find(b => /更多操作|查看|详情/.test((b.getAttribute('aria-label') || b.textContent || '').trim()));
    if (!btn) return false;
    btn.click();
    return (btn.getAttribute('aria-label') || btn.textContent || '').trim().slice(0, 24);
  })()`).catch(() => false);
  record('library', '打开详情/菜单', Boolean(opened), opened || '没有可打开的项');
  await sleep(700);

  // 关掉可能打开的弹层，确认列表还在
  await page.evaluate(`(() => {
    const closer = document.querySelector('[role="dialog"] [aria-label*="关闭"],[role="dialog"] button');
    closer?.click();
  })()`).catch(() => {});
  await sleep(500);
  const backLen = await page.evaluate('document.body.innerText.length').catch(() => 0);
  record('library', '关闭后列表仍在', backLen > 200, `${backLen} 字符`);
} catch (error) {
  record('library', '流程异常', false, error?.message);
}

// ---- 流程 3：皮肤切换后页面仍可用 ----
console.log('\n流程 3：切换皮肤后功能正常');
try {
  await goto('/tasks');
  await sleep(500);
  const skinsBefore = await page.evaluate('document.body.innerText.length').catch(() => 0);

  for (const skin of ['terminal', 'cyberpunk', 'porcelain']) {
    const applied = await page.evaluate(`(() => {
      const btn = [...document.querySelectorAll('button,[role="button"]')]
        .find(b => (b.getAttribute('aria-label') || '').includes('切换皮肤'));
      btn?.click();
      return Boolean(btn);
    })()`).catch(() => false);
    if (!applied) { record('tasks', '切换皮肤', false, '找不到皮肤菜单'); break; }
    await sleep(300);
    const picked = await page.evaluate(`(() => {
      // 菜单项在 ACP 里是 .ds-menu-item（Base UI 的 Item 不保证带 role="menuitem"）。
      // 只按 role 找会全部落空，把"菜单正常展开了"误报成"功能坏了"。
      const items = [...document.querySelectorAll('.ds-menu-item,[role="menuitem"],[role="menuitemradio"],[role="option"]')];
      const target = items.find(i => /${skin}/i.test(i.textContent || ''));
      target?.click();
      return target ? target.textContent.trim().slice(0, 20) : items.map(i => (i.textContent || '').trim().slice(0, 12));
    })()`).catch(() => false);
    await sleep(400);
    if (!picked) { record('tasks', `应用皮肤 ${skin}`, false, '菜单项未找到'); continue; }
    const len = await page.evaluate('document.body.innerText.length').catch(() => 0);
    record('tasks', `应用皮肤 ${skin}`, len > 100, `${len} 字符`);
  }
  const after = await page.evaluate('document.body.innerText.length').catch(() => 0);
  record('tasks', '皮肤切换后内容完整', after > skinsBefore * 0.7, `${skinsBefore} → ${after}`);
} catch (error) {
  record('tasks', '流程异常', false, error?.message);
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(results, null, 2));

const failed = results.filter(r => !r.ok);
console.log(`\n${results.length} 步 · ${failed.length} 失败`);
for (const f of failed) console.log(`  FAIL ${f.flow}/${f.step}: ${f.detail}`);
console.log(`report -> ${OUT}`);

await session.finish().catch(() => {});
process.exit(failed.length ? 1 : 0);
