#!/usr/bin/env node
/**
 * WEB-02 面板布局基线：桌面 / 窄屏 / 移动模拟走查。
 *
 * 使用隔离 headless Chrome + loopback 静态夹具，不加载真实扩展、不访问外网。
 * 对照预置坏页与正常对照页验证 reviewAudit 能发现遮挡/溢出/小触控目标且不误判。
 *
 * 用法：
 *   node scripts/okr-panel-layout-baseline.mjs [--browser <path>] [--out <json>] [--screenshots <dir>]
 */
import { spawn } from 'node:child_process';
import fs from 'node:fs';
import fsp from 'node:fs/promises';
import os from 'node:os';
import path from 'node:path';
import { fileURLToPath } from 'node:url';
import {
  EXTENSION_VERSION,
  buildChromeArgs,
  buildFixtureScript,
  cleanupResources,
  CdpClient,
  createStaticServer,
  delay,
  resolveBrowser,
  waitForDebugEndpoint,
} from './okr-panel-perf-baseline.mjs';
import { reviewAudit } from '../mcp/browser_task/review-audit.mjs';
import { isolatedPhone } from '../mcp/browser_task/mobile-device.mjs';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');
const EXTENSION_DIR = path.join(REPO_ROOT, 'mcp', 'browser_task', 'stagehand-extension');
const TIMEOUT_MS = 15000;

function parseArgs(argv) {
  const options = { browser: null, out: null, screenshots: null, help: false };
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--help' || arg === '-h') { options.help = true; continue; }
    if (arg === '--browser') { options.browser = argv[++i] ?? null; continue; }
    if (arg.startsWith('--browser=')) { options.browser = arg.slice('--browser='.length); continue; }
    if (arg === '--out') { options.out = argv[++i] ?? null; continue; }
    if (arg.startsWith('--out=')) { options.out = arg.slice('--out='.length); continue; }
    if (arg === '--screenshots') { options.screenshots = argv[++i] ?? null; continue; }
    if (arg.startsWith('--screenshots=')) { options.screenshots = arg.slice('--screenshots='.length); continue; }
    throw new Error(`未知参数: ${arg}`);
  }
  return options;
}

function pngDimensions(buffer) {
  if (buffer.length < 24) return null;
  return { width: buffer.readUInt32BE(16), height: buffer.readUInt32BE(20) };
}

const BROKEN_HTML = `<!doctype html><html><head><meta charset="utf-8"><title>broken-control</title>
<style>
  body { margin: 0; font-family: sans-serif; }
  .fixed { width: 1200px; height: 400px; background: #eeeeee; }
  .overlay { position: fixed; inset: 0; background: rgba(0, 0, 0, 0.45); z-index: 10; }
  #tiny { position: absolute; left: 20px; top: 20px; width: 16px; height: 16px; padding: 0; }
</style></head>
<body><div class="fixed"><button id="tiny" type="button">x</button></div><div class="overlay"></div></body></html>`;

const CONTROL_HTML = `<!doctype html><html><head><meta charset="utf-8"><meta name="viewport" content="width=device-width, initial-scale=1"><title>control</title>
<style>
  * { box-sizing: border-box; }
  body { margin: 0; font-family: sans-serif; }
  main { width: 100%; max-width: 420px; margin: 0 auto; padding: 12px; }
  button { min-width: 44px; min-height: 28px; margin: 4px; }
</style></head>
<body><main><h1>Control</h1><button id="ok" type="button">OK</button></main></body></html>`;

function dataUrl(html) {
  return 'data:text/html;charset=utf-8,' + encodeURIComponent(html);
}

async function main() {
  const options = parseArgs(process.argv.slice(2));
  if (options.help) {
    console.log('用法: node scripts/okr-panel-layout-baseline.mjs [--browser <path>] [--out <json>] [--screenshots <dir>]');
    return;
  }
  const failures = [];
  const check = (condition, message) => {
    if (!condition) failures.push(message);
  };

  const browserExecutable = resolveBrowser(options.browser);
  const profileDir = fs.mkdtempSync(path.join(os.tmpdir(), 'aap-layout-profile-'));
  const screenshotDir = options.screenshots ? path.resolve(options.screenshots) : null;
  if (screenshotDir) fs.mkdirSync(screenshotDir, { recursive: true });

  const server = createStaticServer(EXTENSION_DIR);
  await new Promise((resolve, reject) => {
    server.once('error', reject);
    server.listen(0, '127.0.0.1', resolve);
  });
  const serverPort = server.address().port;
  const baseUrl = `http://127.0.0.1:${serverPort}`;

  let chromeProc = null;
  let browserCdp = null;
  let chromeStderr = '';
  const report = {
    schemaVersion: 1,
    generatedAt: new Date().toISOString(),
    ok: false,
    mode: 'isolated-headless-chrome-simulation',
    browser: { executable: path.basename(browserExecutable), version: null, headless: 'headless=new' },
    config: {
      loopbackOnly: true,
      hostResolverRules: 'MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost',
      fixture: 'mcp/browser_task/stagehand-extension/pair.html',
      viewportMatrix: [
        { id: 'desktop-1440', width: 1440, height: 900, mobile: false, dpr: 1 },
        { id: 'desktop-1180', width: 1180, height: 800, mobile: false, dpr: 1 },
        { id: 'narrow-360', width: 360, height: 780, mobile: false, dpr: 1 },
        { id: 'mobile-390-portrait', width: 390, height: 844, mobile: true, dpr: 2 },
        { id: 'mobile-390-landscape', width: 844, height: 390, mobile: true, dpr: 2 },
      ],
      states: ['headers', 'dropdown', 'pair', 'modal-export', 'toast'],
      realDevice: false,
      realExtensionLoaded: false,
    },
    controls: { broken: null, control: null },
    contexts: {},
    rotation: null,
    failures,
    cleanup: null,
  };

  try {
    chromeProc = spawn(browserExecutable, buildChromeArgs(profileDir), {
      windowsHide: true,
      stdio: ['ignore', 'ignore', 'pipe'],
    });
    chromeProc.stderr?.on('data', chunk => { chromeStderr = (chromeStderr + chunk.toString()).slice(-8000); });
    const versionInfo = await waitForDebugEndpoint(profileDir, chromeProc, 20000, () => chromeStderr.trim());
    report.browser.version = versionInfo.Browser || null;
    browserCdp = new CdpClient(versionInfo.webSocketDebuggerUrl);

    const { targetId } = await browserCdp.send('Target.createTarget', { url: 'about:blank', background: false });
    const { sessionId } = await browserCdp.send('Target.attachToTarget', { targetId, flatten: true });
    const send = (method, params = {}) => browserCdp.send(method, params, sessionId, TIMEOUT_MS);
    const evalJs = async expression => {
      const res = await send('Runtime.evaluate', { expression, awaitPromise: true, returnByValue: true });
      if (res.exceptionDetails) {
        throw new Error(`页面脚本异常: ${res.exceptionDetails.exception?.description || res.exceptionDetails.text || 'unknown'}`);
      }
      return res.result?.value;
    };
    const waitFor = async (expression, timeoutMs = 8000) => {
      const deadline = performance.now() + timeoutMs;
      while (performance.now() < deadline) {
        try {
          if (await evalJs(expression)) return true;
        } catch { /* 页面导航中，重试 */ }
        await delay(40);
      }
      throw new Error(`等待页面条件超时: ${expression.slice(0, 120)}`);
    };

    await send('Page.enable');
    await send('Runtime.enable');
    await send('Page.addScriptToEvaluateOnNewDocument', { source: buildFixtureScript() });

    const applyDesktop = async ({ width, height }) => {
      await send('Emulation.setUserAgentOverride', { userAgent: '' });
      await send('Emulation.setTouchEmulationEnabled', { enabled: false });
      await send('Emulation.setDeviceMetricsOverride', { width, height, deviceScaleFactor: 1, mobile: false });
    };
    const applyMobile = async ({ width, height, dpr }) => {
      const phone = isolatedPhone('android', '158');
      const landscape = width > height;
      await send('Emulation.setDeviceMetricsOverride', {
        width,
        height,
        screenWidth: width,
        screenHeight: height,
        deviceScaleFactor: dpr,
        mobile: true,
        screenOrientation: { type: landscape ? 'landscapePrimary' : 'portraitPrimary', angle: landscape ? 90 : 0 },
      });
      await send('Emulation.setTouchEmulationEnabled', { enabled: true, maxTouchPoints: 5 });
      await send('Emulation.setUserAgentOverride', {
        userAgent: phone.userAgent,
        platform: phone.platform,
        userAgentMetadata: phone.userAgentMetadata,
      });
    };
    const navigate = async (url, { fixture = true } = {}) => {
      await send('Page.navigate', { url });
      await waitFor(`document.readyState === 'complete' && location.href.startsWith(${JSON.stringify(url.split('?')[0])})`, 10000);
      if (fixture) {
        await waitFor(`Boolean(window.__PERF_STATE__) && document.getElementById('ext-version')?.textContent === 'v${EXTENSION_VERSION}' && (document.getElementById('status')?.textContent || '') === window.__PERF_STATE__.pairState.message`);
      }
      await delay(60);
    };

    const auditExpression = spec => {
      const viewport = spec.mobile
        ? { width: spec.width, height: spec.height, mobile: true, deviceScaleFactor: spec.dpr, mobilePlatform: 'android' }
        : { width: spec.width, height: spec.height, mobile: false };
      return `(${reviewAudit.toString()})(${JSON.stringify({ op: 'audit', viewport, limit: 100 })})`;
    };
    const runAudit = async spec => evalJs(auditExpression(spec));
    const summarizeAudit = audit => {
      const byRule = {};
      for (const issue of audit.issues || []) byRule[issue.rule] = (byRule[issue.rule] || 0) + 1;
      const program = (audit.issues || []).filter(issue => issue.judgment === 'program');
      const needsReview = (audit.issues || []).filter(issue => issue.judgment !== 'program');
      return {
        context: audit.context,
        issueCount: (audit.issues || []).length,
        byRule,
        programIssues: program.map(issue => ({ rule: issue.rule, target: issue.target?.tag, selector: issue.target?.selector, actual: issue.actual, expected: issue.expected })),
        needsReview: needsReview.slice(0, 10).map(issue => ({ rule: issue.rule, target: issue.target?.tag, selector: issue.target?.selector, status: issue.status })),
        observationCount: (audit.states || []).length,
      };
    };

    const layoutMetricsExpression = `(() => {
      const rect = el => {
        if (!el) return null;
        const r = el.getBoundingClientRect();
        return { left: Math.round(r.left * 100) / 100, top: Math.round(r.top * 100) / 100, right: Math.round(r.right * 100) / 100, bottom: Math.round(r.bottom * 100) / 100, width: Math.round(r.width * 100) / 100, height: Math.round(r.height * 100) / 100 };
      };
      const html = document.documentElement;
      const body = document.body;
      const app = document.querySelector('.app');
      const fixed = [...document.querySelectorAll('.toast, .dd-menu, .modal')].filter(el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && !el.classList.contains('hidden');
      }).map(el => ({ name: el.id || el.className, rect: rect(el) }));
      return {
        innerWidth, innerHeight, dpr: devicePixelRatio,
        visualViewport: visualViewport ? { width: visualViewport.width, height: visualViewport.height, scale: visualViewport.scale } : null,
        html: { clientWidth: html.clientWidth, scrollWidth: html.scrollWidth, clientHeight: html.clientHeight, scrollHeight: html.scrollHeight },
        body: { clientWidth: body.clientWidth, scrollWidth: body.scrollWidth, clientHeight: body.clientHeight, scrollHeight: body.scrollHeight },
        app: rect(app),
        fixed,
        horizontalOverflow: Math.max(html.scrollWidth - html.clientWidth, body.scrollWidth - body.clientWidth),
      };
    })()`;
    const checkLayout = (contextId, stateName, metrics, spec) => {
      check(metrics.horizontalOverflow <= 1, `${contextId}/${stateName}: 横向溢出 ${metrics.horizontalOverflow}px`);
      check(metrics.app && metrics.app.left >= -1 && metrics.app.right <= metrics.innerWidth + 1, `${contextId}/${stateName}: .app 越界 ${JSON.stringify(metrics.app)}`);
      const expectedWidth = Math.min(540, metrics.innerWidth);
      check(metrics.app && Math.abs(metrics.app.width - expectedWidth) <= 0.5, `${contextId}/${stateName}: .app 宽度 ${metrics.app?.width}，预期 ${expectedWidth}`);
      for (const fixed of metrics.fixed) {
        const { rect, name } = fixed;
        check(rect.left >= -1 && rect.right <= metrics.innerWidth + 1, `${contextId}/${stateName}: 浮层 ${name} 横向越界 ${JSON.stringify(rect)}`);
        check(rect.top >= -1 && rect.bottom <= metrics.innerHeight + 1, `${contextId}/${stateName}: 浮层 ${name} 纵向越界 ${JSON.stringify(rect)}`);
      }
      if (spec.mobile) {
        check(metrics.innerWidth === spec.width && metrics.innerHeight === spec.height, `${contextId}/${stateName}: 视口与模拟参数不一致`);
      }
      return metrics;
    };

    const occlusionExpression = scopeSelector => `(() => {
      const visible = el => {
        const r = el.getBoundingClientRect();
        const s = getComputedStyle(el);
        return r.width > 0 && r.height > 0 && s.display !== 'none' && s.visibility !== 'hidden' && (!el.checkVisibility || el.checkVisibility({ opacityProperty: true }));
      };
      const root = ${scopeSelector ? `document.querySelector(${JSON.stringify(scopeSelector)})` : 'document'};
      if (!root) return { total: 0, failed: [{ id: 'missing-scope', selector: ${JSON.stringify(scopeSelector)} }] };
      const nodes = [...root.querySelectorAll('button,a[href],input,select,textarea,[role=button],[role=option],[role=menuitem]')]
        .filter(el => visible(el) && !el.disabled && el.getAttribute('aria-disabled') !== 'true');
      const failed = [];
      let checked = 0;
      for (const el of nodes) {
        el.scrollIntoView({ block: 'center', inline: 'center' });
        const r = el.getBoundingClientRect();
        if (r.width <= 0 || r.height <= 0) continue;
        const cx = r.left + r.width / 2;
        const cy = r.top + r.height / 2;
        const inViewport = cx >= 0 && cy >= 0 && cx <= innerWidth && cy <= innerHeight;
        const stack = inViewport ? document.elementsFromPoint(cx, cy) : [];
        const top = stack[0] || null;
        const ownHit = Boolean(top && (top === el || el.contains(top)));
        checked += 1;
        if (!inViewport || !ownHit) {
          failed.push({
            id: el.id || el.className || el.tagName,
            text: (el.textContent || '').trim().slice(0, 24),
            inViewport,
            top: top ? (top.id || top.className || top.tagName) : null,
            box: { x: Math.round(cx), y: Math.round(cy), width: Math.round(r.width), height: Math.round(r.height) },
          });
        }
      }
      return { total: checked, failed };
    })()`;
    const checkOcclusion = async (contextId, stateName, scopeSelector = null) => {
      const result = await evalJs(occlusionExpression(scopeSelector));
      check(result.failed.length === 0, `${contextId}/${stateName}: 存在不可点击/被遮挡控件 ${JSON.stringify(result.failed.slice(0, 4))}`);
      return result;
    };

    const screenshots = [];
    const capture = async (contextId, stateName) => {
      if (!screenshotDir) return null;
      const res = await send('Page.captureScreenshot', { format: 'png', fromSurface: true, captureBeyondViewport: false });
      const buffer = Buffer.from(res.data, 'base64');
      const fileName = `${contextId}-${stateName}.png`;
      await fsp.writeFile(path.join(screenshotDir, fileName), buffer);
      const dims = pngDimensions(buffer);
      const entry = { context: contextId, state: stateName, file: fileName, bytes: buffer.length, ...dims };
      screenshots.push(entry);
      return entry;
    };

    const ensureTab = async tab => {
      await evalJs(`(() => {
        const btn = document.getElementById(${JSON.stringify(`tab-btn-${tab}`)});
        if (!btn) throw new Error('missing tab button');
        if (btn.getAttribute('aria-selected') !== 'true') btn.click();
        return true;
      })()`);
      await waitFor(`!document.getElementById(${JSON.stringify(`tab-${tab}`)}).classList.contains('hidden')`);
      await delay(40);
    };

    const runPanelState = async (contextId, spec, stateName) => {
      await navigate(`${baseUrl}/pair.html?scenario=populated`);
      let scope = null;
      if (stateName === 'dropdown') {
        await evalJs(`document.getElementById('profile-trigger').click()`);
        await waitFor(`!document.getElementById('profile-menu').classList.contains('hidden')`);
        scope = '#profile-menu';
      } else if (stateName === 'pair') {
        await ensureTab('pair');
      } else if (stateName === 'modal-export') {
        await evalJs(`document.getElementById('btn-header-io').click()`);
        await waitFor(`!document.getElementById('modal-io').classList.contains('hidden')`);
        await evalJs(`document.querySelector('#modal-io [data-io-mode="export"]').click()`);
        await waitFor(`!document.getElementById('export-pane').classList.contains('hidden')`);
        scope = '#modal-io .modal';
      } else if (stateName === 'toast') {
        await evalJs(`document.getElementById('btn-new-profile').click()`);
        await waitFor(`!document.getElementById('toast').classList.contains('hidden')`);
      } else {
        await ensureTab('headers');
      }
      await delay(80);
      const audit = await runAudit(spec);
      const summary = summarizeAudit(audit);
      check(summary.programIssues.length === 0, `${contextId}/${stateName}: 审计程序规则未通过 ${JSON.stringify(summary.programIssues.slice(0, 4))}`);
      if (spec.mobile) {
        check(audit.context.mobileVerified === true, `${contextId}/${stateName}: mobileVerified 必须为 true`);
        check(audit.context.metaViewport.present && audit.context.metaViewport.deviceWidth && audit.context.metaViewport.initialScale === 1, `${contextId}/${stateName}: meta viewport 不完整`);
      }
      const metrics = checkLayout(contextId, stateName, await evalJs(layoutMetricsExpression), spec);
      const occlusion = await checkOcclusion(contextId, stateName, scope);
      const shot = await capture(contextId, stateName);
      return { audit: summary, metrics, occlusion, screenshot: shot ? shot.file : null };
    };

    // 1) 预置坏页 / 正常对照页（移动模拟 390x844）
    const controlSpec = { width: 390, height: 844, mobile: true, dpr: 2 };
    await applyMobile(controlSpec);
    await navigate(dataUrl(BROKEN_HTML), { fixture: false });
    const brokenAudit = await runAudit(controlSpec);
    const brokenRules = [...new Set((brokenAudit.issues || []).map(issue => issue.rule))].sort();
    report.controls.broken = {
      mobileVerified: brokenAudit.context.mobileVerified,
      issueCount: (brokenAudit.issues || []).length,
      rules: brokenRules,
      issues: (brokenAudit.issues || []).slice(0, 12).map(issue => ({ rule: issue.rule, judgment: issue.judgment, status: issue.status, actual: issue.actual, expected: issue.expected })),
    };
    for (const rule of ['mobile-viewport', 'responsive-width', 'small-touch-target', 'interaction-hit']) {
      check(brokenRules.includes(rule), `坏对照页未检出规则 ${rule}（实际: ${brokenRules.join(',')}）`);
    }
    await navigate(dataUrl(CONTROL_HTML), { fixture: false });
    const cleanAudit = await runAudit(controlSpec);
    report.controls.control = {
      mobileVerified: cleanAudit.context.mobileVerified,
      issueCount: (cleanAudit.issues || []).length,
      rules: [...new Set((cleanAudit.issues || []).map(issue => issue.rule))].sort(),
      issues: (cleanAudit.issues || []).slice(0, 8).map(issue => ({ rule: issue.rule, judgment: issue.judgment, actual: issue.actual })),
    };
    check((cleanAudit.issues || []).length === 0, `正常对照页误报: ${JSON.stringify(report.controls.control.issues)}`);

    // 2) 面板视口矩阵
    const specs = report.config.viewportMatrix;
    for (const spec of specs) {
      const contextId = spec.id;
      if (spec.mobile) await applyMobile(spec);
      else await applyDesktop(spec);
      const contextReport = { spec, states: {} };
      for (const stateName of report.config.states) {
        contextReport.states[stateName] = await runPanelState(contextId, spec, stateName);
      }

      // 触摸/滚动交互（移动模拟）
      if (spec.mobile) {
        await navigate(`${baseUrl}/pair.html?scenario=populated`);
        const tabCenter = await evalJs(`(() => {
          const r = document.getElementById('tab-btn-pair').getBoundingClientRect();
          return { x: r.left + r.width / 2, y: r.top + r.height / 2 };
        })()`);
        await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: tabCenter.x, y: tabCenter.y, id: 1 }] });
        await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
        await waitFor(`!document.getElementById('tab-pair').classList.contains('hidden')`, 4000);
        const pairVisible = await evalJs(`!document.getElementById('tab-pair').classList.contains('hidden')`);
        check(pairVisible, `${contextId}: 触摸点击配对 Tab 未生效`);
        await ensureTab('headers');
        const scrollBefore = await evalJs(`(() => {
          const el = document.getElementById('tab-headers');
          const list = document.getElementById('headers-list');
          const r = el.getBoundingClientRect();
          return {
            top: el.scrollTop,
            listTop: list ? list.scrollTop : 0,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            x: r.left + r.width / 2,
            y: r.top + Math.min(24, r.height / 4),
          };
        })()`);
        let scrollAfterTop = scrollBefore.top;
        let scrollAfterList = scrollBefore.listTop;
        const maxScroll = scrollBefore.scrollHeight - scrollBefore.clientHeight;
        const scrollable = maxScroll >= 24;
        if (scrollable) {
          const startX = Math.round(scrollBefore.x);
          const startY = Math.round(scrollBefore.y);
          const dragDistance = Math.min(120, maxScroll);
          await send('Input.dispatchTouchEvent', { type: 'touchStart', touchPoints: [{ x: startX, y: startY, id: 1 }] });
          for (let step = 1; step <= 6; step += 1) {
            await send('Input.dispatchTouchEvent', {
              type: 'touchMove',
              touchPoints: [{ x: startX, y: startY - Math.round((dragDistance * step) / 6), id: 1 }],
            });
            await delay(16);
          }
          await send('Input.dispatchTouchEvent', { type: 'touchEnd', touchPoints: [] });
          await delay(200);
          const after = await evalJs(`(() => ({ top: document.getElementById('tab-headers').scrollTop, listTop: document.getElementById('headers-list')?.scrollTop || 0 }))()`);
          scrollAfterTop = after.top;
          scrollAfterList = after.listTop;
          check(scrollAfterTop !== scrollBefore.top || scrollAfterList !== scrollBefore.listTop, `${contextId}: 触摸拖动未改变滚动位置 (maxScroll=${maxScroll})`);
        }
        contextReport.interaction = {
          touchTabTap: pairVisible,
          scroll: { before: scrollBefore.top, after: scrollAfterTop, listBefore: scrollBefore.listTop, listAfter: scrollAfterList, scrollable, maxScroll },
        };
      } else {
        await navigate(`${baseUrl}/pair.html?scenario=populated`);
        await ensureTab('headers');
        const scrollBefore = await evalJs(`(() => {
          const el = document.getElementById('tab-headers');
          const list = document.getElementById('headers-list');
          const r = el.getBoundingClientRect();
          return {
            top: el.scrollTop,
            listTop: list ? list.scrollTop : 0,
            scrollHeight: el.scrollHeight,
            clientHeight: el.clientHeight,
            x: r.left + r.width / 2,
            y: r.top + Math.min(24, r.height / 4),
          };
        })()`);
        let scrollAfterTop = scrollBefore.top;
        let scrollAfterList = scrollBefore.listTop;
        const maxScroll = scrollBefore.scrollHeight - scrollBefore.clientHeight;
        const scrollable = maxScroll >= 24;
        if (scrollable) {
          await send('Input.dispatchMouseEvent', {
            type: 'mouseWheel',
            x: Math.round(scrollBefore.x),
            y: Math.round(scrollBefore.y),
            deltaX: 0,
            deltaY: Math.min(160, maxScroll),
          });
          await delay(200);
          const after = await evalJs(`(() => ({ top: document.getElementById('tab-headers').scrollTop, listTop: document.getElementById('headers-list')?.scrollTop || 0 }))()`);
          scrollAfterTop = after.top;
          scrollAfterList = after.listTop;
          check(scrollAfterTop !== scrollBefore.top || scrollAfterList !== scrollBefore.listTop, `${contextId}: 桌面滚轮未改变滚动位置`);
        }
        contextReport.interaction = {
          scroll: { before: scrollBefore.top, after: scrollAfterTop, listBefore: scrollBefore.listTop, listAfter: scrollAfterList, scrollable, maxScroll },
        };
      }
      report.contexts[contextId] = contextReport;
    }

    // 3) 同页横竖方向切换
    const portrait = { width: 390, height: 844, dpr: 2, mobile: true };
    const landscape = { width: 844, height: 390, dpr: 2, mobile: true };
    await applyMobile(portrait);
    await navigate(`${baseUrl}/pair.html?scenario=populated`);
    await ensureTab('pair');
    const portraitAudit = await runAudit(portrait);
    const portraitMetrics = checkLayout('rotation-portrait', 'pair', await evalJs(layoutMetricsExpression), portrait);
    check(summarizeAudit(portraitAudit).programIssues.length === 0, 'rotation-portrait: 审计程序规则未通过');
    const portraitShot = await capture('rotation', 'portrait');

    await applyMobile(landscape);
    await delay(120);
    const landscapeAudit = await runAudit(landscape);
    const landscapeMetrics = checkLayout('rotation-landscape', 'pair', await evalJs(layoutMetricsExpression), landscape);
    check(summarizeAudit(landscapeAudit).programIssues.length === 0, 'rotation-landscape: 审计程序规则未通过');
    const stillPair = await evalJs(`!document.getElementById('tab-pair').classList.contains('hidden') && document.getElementById('tab-btn-pair').getAttribute('aria-selected') === 'true'`);
    check(stillPair, '横竖切换后当前 Tab 状态未保持');
    const landscapeShot = await capture('rotation', 'landscape');

    await applyMobile(portrait);
    await delay(120);
    const backAudit = await runAudit(portrait);
    const backMetrics = checkLayout('rotation-back', 'pair', await evalJs(layoutMetricsExpression), portrait);
    check(summarizeAudit(backAudit).programIssues.length === 0, 'rotation-back: 审计程序规则未通过');
    const backPair = await evalJs(`!document.getElementById('tab-pair').classList.contains('hidden')`);
    check(backPair, '切回竖屏后当前 Tab 状态未保持');
    report.rotation = {
      portrait: { audit: summarizeAudit(portraitAudit), metrics: portraitMetrics, screenshot: portraitShot?.file || null },
      landscape: { audit: summarizeAudit(landscapeAudit), metrics: landscapeMetrics, screenshot: landscapeShot?.file || null, statePreserved: stillPair },
      backToPortrait: { audit: summarizeAudit(backAudit), metrics: backMetrics, statePreserved: backPair },
    };
    report.screenshots = screenshots;
  } catch (error) {
    failures.push(`fatal: ${String(error?.stack || error)}`);
  } finally {
    try {
      report.cleanup = await cleanupResources({
        browserCdp,
        chromeProc,
        server,
        profileDir,
        telemetry: null,
      });
    } catch (error) {
      failures.push(`cleanup: ${String(error?.message || error)}`);
    }
  }

  report.ok = failures.length === 0;
  if (options.out) {
    const outPath = path.resolve(options.out);
    fs.mkdirSync(path.dirname(outPath), { recursive: true });
    await fsp.writeFile(outPath, JSON.stringify(report, null, 2));
  }
  const summary = {
    ok: report.ok,
    failures: report.failures.slice(0, 12),
    contexts: Object.keys(report.contexts),
    brokenRules: report.controls.broken?.rules || [],
    controlIssues: report.controls.control?.issueCount ?? null,
    screenshots: report.screenshots?.length || 0,
    cleanup: report.cleanup ? { browserExited: report.cleanup.browserExited, serverClosed: report.cleanup.serverClosed, profileRemoved: report.cleanup.profileRemoved, leftoverProcessCount: report.cleanup.leftoverProcessCount } : null,
  };
  console.log(JSON.stringify(summary, null, 2));
  if (!report.ok) process.exitCode = 1;
}

await main();
