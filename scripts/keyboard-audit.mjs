/**
 * 真实键盘遍历验证：连续按 Tab，看焦点顺序是否合理、有没有掉进陷阱。
 *
 * ux-audit 只做静态检查（有没有 tabindex="-1"、有没有 focus-visible 样式）。
 * 真实使用者遇到的是另一类问题：焦点跳过重要控件、焦点跑到页面外、
 * 或焦点顺序与视觉顺序相反。这些只有真按 Tab 才能发现。
 */
import path from 'node:path';
import os from 'node:os';
import fs from 'node:fs/promises';
import { fileURLToPath } from 'node:url';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';
import { navigateWithHealing, evaluateWhenReady } from '../mcp/browser_task/stagehand-navigation-heal.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => {
    const m = String(r?.message ?? r).slice(0, 140);
    if (!/superseded|Target closed|did not respond/i.test(m)) console.error(`[kb] ${e}: ${m}`);
  });
}

const HERE = path.dirname(fileURLToPath(import.meta.url));
const ORIGIN = 'http://127.0.0.1:5174';
const OUT = path.resolve(path.join(HERE, '..', '.local', 'keyboard-audit.json'));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTES = ['/', '/tasks', '/assets', '/library', '/music', '/design', '/settings', '/workflows'];
const MAX_TABS = 25;

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

/**
 * 发送一次 Tab 键。
 *
 * 这里不能用 page.keyboard —— 这个 relay 暴露的 page 对象没有 Playwright 的
 * keyboard 接口。第一版写 page.keyboard?.press?.('Tab')，可选链静默失败，
 * 于是 8 个路由全被报成"按 Tab 无法移动焦点"——是脚本不会按键，不是页面坏了。
 *
 * 真实可用的接口是 page.sendCDP(method, params)（见 stagehand-native-client.mjs
 * 里用它发 Emulation.* 的写法），直接发 Input.dispatchKeyEvent，
 * 按下与抬起两条都要发。
 */
async function pressTab() {
  const base = {
    key: 'Tab',
    code: 'Tab',
    windowsVirtualKeyCode: 9,
    nativeVirtualKeyCode: 9,
  };
  await page.sendCDP('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', ...base, text: '\t', unmodifiedText: '\t',
  }).catch(() => {});
  await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyUp', ...base }).catch(() => {});
}

const READ = `(() => {
  const el = document.activeElement;
  if (!el || el === document.body) return { tag: 'BODY', text: '', inView: true };
  const r = el.getBoundingClientRect();
  return {
    tag: el.tagName.toLowerCase(),
    text: (el.getAttribute('aria-label') || el.textContent || el.getAttribute('placeholder') || '').trim().slice(0, 28),
    role: el.getAttribute('role') || '',
    inView: r.width > 0 && r.height > 0,
    // 焦点在可视区外通常意味着还有未滚动的区域，不算错，但值得记录
    visibleInViewport: r.top < window.innerHeight && r.bottom > 0,
  };
})()`;

const rows = [];
for (const route of ROUTES) {
  await navigateWithHealing(page, ORIGIN + route, {
    timeoutMs: 30_000,
    readState: () => page.evaluate(`(() => ({
      currentUrl: location.href, readyState: document.readyState,
      bodyTextLength: document.body ? document.body.innerText.trim().length : 0,
      hasMainContent: Boolean(document.querySelector('h1, main')),
    }))()`),
  }).catch(() => {});

  /**
   * 不要在这里手动 focus body。
   *
   * 第一版调了 document.body.focus?.()，而 body 默认没有 tabindex，
   * focus() 是空操作，但随后的读取会把"焦点仍在 body"全程记成 0 个节点。
   * 正确做法是直接发 Tab——刚才的最小验证（kb-capability-probe.mjs）证明
   * Input.dispatchKeyEvent 能从 BODY 正常走到第一个可聚焦元素。
   */
  await page.evaluate('window.scrollTo(0, 0)').catch(() => {});
  const sequence = [];
  const seen = new Set();
  let stuck = 0;

  for (let i = 0; i < MAX_TABS; i += 1) {
    await pressTab();
    // evaluateWhenReady 期望的是一个"求值函数"，不是表达式字符串。
    // 传字符串会立刻抛 "evaluate is not a function"，被 catch 吞成 null，
    // 于是每个路由只测到 1 个节点就停、还报"0 个问题"——静默的假绿。
    const cur = await evaluateWhenReady(() => page.evaluate(READ), { retries: 3, delayMs: 120 }).catch(error => {
      if (i === 0) console.error(`  [${route}] 读取焦点失败: ${String(error?.message ?? error).slice(0, 100)}`);
      return null;
    });
    if (!cur) { sequence.push({ key: 'READ_FAILED', tag: 'READ_FAILED', text: '' }); break; }
    const key = `${cur.tag}|${cur.text}`;
    // 焦点连续两次落在同一个元素 = 焦点陷阱
    if (sequence.length && sequence.at(-1).key === key) {
      stuck += 1;
      if (stuck >= 2) break;
    } else stuck = 0;
    sequence.push({ key, ...cur });
    seen.add(key);
  }

  const issues = [];
  // READ_FAILED 是"读不到"，不是"没问题"——必须单独报出来，
  // 否则求值失败会被当成"页面键盘可用"的假绿。
  const readFailed = sequence.some(s => s.key === 'READ_FAILED');
  const real = sequence.filter(s => s.key !== 'READ_FAILED');
  if (readFailed) issues.push('读取焦点状态失败（结论不可用）');
  if (!readFailed && real.length === 0) issues.push('按 Tab 无法移动焦点');
  if (stuck >= 2) issues.push('焦点陷阱：连续 Tab 停在同一元素');
  const bodyCount = real.filter(s => s.tag === 'body').length;
  if (bodyCount > 2) issues.push(`焦点 ${bodyCount} 次落在 body 上`);
  const invisible = real.filter(s => s.inView === false);
  if (invisible.length) issues.push(`${invisible.length} 个焦点元素不可见（0 尺寸）`);

  rows.push({ route, count: sequence.length, issues, sequence: sequence.map(s => `${s.tag}:${s.text}`) });
  console.log(`${route.padEnd(11)} ${String(sequence.length).padStart(2)} 个焦点节点${issues.length ? '  ⚠ ' + issues.join('; ') : '  ok'}`);
  if (process.env.VERBOSE) console.log('    ' + sequence.map(s => `${s.tag}:${s.text}`).join(' → '));
}

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));

const bad = rows.filter(r => r.issues.length);
console.log(`\n${rows.length} 路由 · ${bad.length} 个有键盘问题`);
for (const b of bad) console.log(`  ${b.route}: ${b.issues.join('; ')}`);
console.log(`report -> ${OUT}`);

await session.finish().catch(() => {});
process.exit(bad.length ? 1 : 0);
