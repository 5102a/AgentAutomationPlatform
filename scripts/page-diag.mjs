/**
 * 读取 /workflows 页面的真实状态与控制台错误。
 *
 * 计时测试里这个路由连续 6 次都是 len=0、links=0——页面是空白的。
 * 先确认是渲染异常、JS 报错，还是数据加载卡住。
 */
import path from 'node:path';
import os from 'node:os';
import { setTimeout as sleep } from 'node:timers/promises';
import { connectStagehandNative } from '../mcp/browser_task/stagehand-native-client.mjs';
import { readState } from '../mcp/browser_task/stagehand-native-state.mjs';
import { selectSession } from '../mcp/browser_task/session-routing.mjs';

for (const e of ['unhandledRejection', 'uncaughtException']) {
  process.on(e, r => console.error(`[wfdiag] ${e}: ${String(r?.message ?? r).slice(0, 140)}`));
}

const ORIGIN = 'http://127.0.0.1:5174';
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');
const ROUTE = process.argv[2] ?? '/workflows';

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

// 先导航到目标页再装收集器：about:blank 上的执行上下文不完整，
// 在它上面 evaluate 或再导航都会以 "main world not ready"/"invalid URL" 失败。
await page.goto(ORIGIN + ROUTE, { waitUntil: 'domcontentloaded', timeoutMs: 45_000 });
await page.evaluate(`(() => {
  window.__aapErrors = [];
  window.addEventListener('error', e => window.__aapErrors.push({
    kind: 'error', message: String(e.message || e.error || ''), source: e.filename, line: e.lineno,
  }));
  window.addEventListener('unhandledrejection', e => window.__aapErrors.push({
    kind: 'rejection', message: String(e.reason?.message ?? e.reason ?? ''),
  }));
  return true;
})()`).catch(() => {});
// 再导航一次，这次收集器已经装好，能抓到渲染期间的错误
await page.goto(ORIGIN + ROUTE, { waitUntil: 'domcontentloaded', timeoutMs: 45_000 });
await sleep(2500);

const snapshot = await page.evaluate(`JSON.stringify((() => {
  const root = document.getElementById('root');
  const body = document.body;
  return {
    url: location.href,
    ready: document.readyState,
    rootExists: Boolean(root),
    rootChildren: root ? root.children.length : -1,
    rootHTMLLength: root ? root.innerHTML.length : -1,
    rootHTMLHead: root ? root.innerHTML.slice(0, 300) : '',
    bodyTextLen: body ? body.innerText.length : -1,
    bodyText: body ? body.innerText.slice(0, 300) : '',
    errors: window.__aapErrors || [],
    hasSkinScript: Boolean(window.AcpSkin),
  };
})())`).catch(e => JSON.stringify({ probeFailed: String(e?.message).slice(0, 200) }));

console.log(JSON.stringify(JSON.parse(snapshot), null, 2));

await session.finish().catch(() => {});
