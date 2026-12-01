/**
 * 最小验证：能否通过 CDP 让焦点移动。
 *
 * 键盘审计两次报"按 Tab 无法移动焦点"，两次都是脚本不会按键。
 * 先把这个能力单独验证通，再谈页面有没有键盘问题。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[kbtest] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

await page.goto(ORIGIN + '/tasks', { waitUntil: 'domcontentloaded', timeoutMs: 40_000 });
await sleep(1500);

const active = () => page.evaluate(`(() => {
  const el = document.activeElement;
  return el ? { tag: el.tagName, text: (el.getAttribute('aria-label') || el.textContent || '').trim().slice(0, 24) } : null;
})()`);

console.log('初始焦点:', JSON.stringify(await active()));

console.log('\n方法 A：page.sendCDP(Input.dispatchKeyEvent)');
try {
  await page.sendCDP('Input.dispatchKeyEvent', {
    type: 'rawKeyDown', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9, text: '\t', unmodifiedText: '\t',
  });
  await page.sendCDP('Input.dispatchKeyEvent', { type: 'keyUp', key: 'Tab', code: 'Tab', windowsVirtualKeyCode: 9, nativeVirtualKeyCode: 9 });
  await sleep(200);
  console.log('  结果:', JSON.stringify(await active()));
} catch (e) {
  console.log('  失败:', String(e?.message ?? e).slice(0, 120));
}

console.log('\n方法 B：page.keyboard 是否存在');
console.log('  page.keyboard =', typeof page.keyboard);

console.log('\n方法 C：直接用 DOM 移动焦点（作为对照）');
try {
  const moved = await page.evaluate(`(() => {
    const first = document.querySelector('a[href],button:not([disabled]),input,[tabindex]:not([tabindex="-1"])');
    if (!first) return null;
    first.focus();
    const el = document.activeElement;
    return { tag: el.tagName, text: (el.textContent || '').trim().slice(0, 24) };
  })()`);
  console.log('  结果:', JSON.stringify(moved));
} catch (e) {
  console.log('  失败:', String(e?.message ?? e).slice(0, 120));
}

await session.finish().catch(() => {});
