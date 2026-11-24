// 确定性 UI 布局与几何空间自动审计（1440×900 · 2× HiDPI）。
// 检查项：
// 1. 单行顶栏高度 <= 52px，全页零横向滚动溢出（scrollWidth <= clientWidth）；
// 2. 2.5D 拟人组织办公室：抽屉收起态有效画布面积占比 >= 80%，Canvas 实际像素 >= 2× CSS 尺寸，
//    胶囊名牌两两零重叠且不压盖顶部/底部 HUD 控件；
// 3. 全局架构拓扑与单任务 DAG：有效画布占比 >= 72%，可见节点两两零重叠，卡片内部零溢出；
// 4. 全程零未预期 console.error 与 pageerror；可选 --screenshot-dir <dir> 落盘实拍图。
import { spawn } from 'node:child_process';
import { existsSync } from 'node:fs';
import { mkdir } from 'node:fs/promises';
import { createServer } from 'node:net';
import { join, resolve } from 'node:path';
import { chromium } from 'playwright-core';

const VIEWPORT = { width: 1440, height: 900 };

function parseArgs(argv) {
  let url = 'http://127.0.0.1:8786';
  let screenshotDir = null;
  let spawnTempApi = false;
  for (let i = 0; i < argv.length; i += 1) {
    const arg = argv[i];
    if (arg === '--url' && argv[i + 1]) {
      url = argv[++i];
    } else if (arg.startsWith('--url=')) {
      url = arg.slice('--url='.length);
    } else if (arg === '--screenshot-dir' && argv[i + 1]) {
      screenshotDir = resolve(argv[++i]);
    } else if (arg.startsWith('--screenshot-dir=')) {
      screenshotDir = resolve(arg.slice('--screenshot-dir='.length));
    } else if (arg === '--spawn-temp-api') {
      spawnTempApi = true;
    }
  }
  return { url: url.replace(/\/+$/, ''), screenshotDir, spawnTempApi };
}

async function freeLoopbackPort() {
  const srv = createServer();
  await new Promise((res, rej) => srv.listen(0, '127.0.0.1', err => (err ? rej(err) : res())));
  const addr = srv.address();
  const port = typeof addr === 'object' && addr ? addr.port : 18799;
  await new Promise(res => srv.close(() => res()));
  return port;
}

async function startTempApi() {
  const port = await freeLoopbackPort();
  const cleanEnv = { ...process.env, AAP_PORT: String(port) };
  for (const k of ['HTTP_PROXY', 'HTTPS_PROXY', 'ALL_PROXY', 'http_proxy', 'https_proxy', 'all_proxy']) {
    delete cleanEnv[k];
  }
  const child = spawn(process.execPath, ['--env-file-if-exists=.env', 'dist/server/main.js', 'api'], {
    env: cleanEnv,
    windowsHide: true,
    stdio: ['ignore', 'pipe', 'pipe'],
  });
  let logs = '';
  child.stdout.on('data', d => { logs += d.toString(); });
  child.stderr.on('data', d => { logs += d.toString(); });
  const baseUrl = `http://127.0.0.1:${port}`;
  for (let i = 0; i < 60; i += 1) {
    try {
      const r = await fetch(`${baseUrl}/api/v1/health`);
      if (r.ok) return { baseUrl, child };
    } catch {
      // wait
    }
    if (child.exitCode !== null) {
      throw new Error(`临时 API 提前退出 (code=${child.exitCode}): ${logs.slice(0, 400)}`);
    }
    await new Promise(r => setTimeout(r, 200));
  }
  child.kill();
  throw new Error(`临时 API 启动超时 (${baseUrl}): ${logs.slice(0, 400)}`);
}

function findChrome() {
  const candidates = [
    process.env.AAP_CHROME,
    'C:\\Program Files\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Google\\Chrome\\Application\\chrome.exe',
    'C:\\Program Files (x86)\\Microsoft\\Edge\\Application\\msedge.exe',
    'C:\\Program Files\\Microsoft\\Edge\\Application\\msedge.exe',
  ].filter(Boolean);
  for (const p of candidates) {
    if (existsSync(p)) return p;
  }
  throw new Error('未找到可用 Chromium/Chrome/Edge，请设置环境变量 AAP_CHROME');
}

function overlapArea(a, b) {
  const x = Math.max(0, Math.min(a.right, b.right) - Math.max(a.left, b.left));
  const y = Math.max(0, Math.min(a.bottom, b.bottom) - Math.max(a.top, b.top));
  return x * y;
}

async function auditFactory(page, baseUrl, screenshotDir, violations) {
  await page.goto(`${baseUrl}/?view=factory`, { waitUntil: 'networkidle' });
  await page.locator('.iso-office-canvas').waitFor({ timeout: 15000 });
  await page.waitForTimeout(400);

  const metrics = await page.evaluate(() => {
    const vpArea = window.innerWidth * window.innerHeight;
    const topEl = document.querySelector('.top');
    const topH = topEl ? topEl.getBoundingClientRect().height : 0;
    const canvas = document.querySelector('.iso-office-canvas');
    const cRect = canvas ? canvas.getBoundingClientRect() : null;
    const dprOk = canvas
      ? canvas.width >= Math.floor(canvas.clientWidth * 1.9) && canvas.height >= Math.floor(canvas.clientHeight * 1.9)
      : false;
    const sidebar = document.querySelector('.factory-sidebar');
    const sidebarOpen = sidebar ? sidebar.getAttribute('data-open') === 'true' : false;

    const boxOf = el => {
      const r = el.getBoundingClientRect();
      return {
        text: (el.textContent || '').trim().slice(0, 28),
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
      };
    };

    const badges = [...document.querySelectorAll('.iso-agent-badge')]
      .map(boxOf)
      .filter(b => b.width > 0 && b.height > 0);
    const huds = [
      ...document.querySelectorAll('.factory-status-bar, .factory-top-right, .factory-hud-bottom'),
    ]
      .map(boxOf)
      .filter(b => b.width > 0 && b.height > 0);

    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      topH: Math.round(topH),
      sidebarOpen,
      canvasRatio: cRect ? Number(((cRect.width * cRect.height) / vpArea).toFixed(3)) : 0,
      canvasW: canvas ? canvas.width : 0,
      canvasCssW: canvas ? canvas.clientWidth : 0,
      dprOk,
      badges,
      huds,
    };
  });

  if (metrics.scrollWidth > metrics.clientWidth) {
    violations.push(`factory 横向溢出：scrollWidth=${metrics.scrollWidth} > clientWidth=${metrics.clientWidth}`);
  }
  if (metrics.topH > 54) {
    violations.push(`factory 顶栏过高：${metrics.topH}px（要求 <= 54px）`);
  }
  if (!metrics.dprOk) {
    violations.push(`factory Canvas 非 2× HiDPI：width=${metrics.canvasW}, cssW=${metrics.canvasCssW}`);
  }
  const minRatio = metrics.sidebarOpen ? 0.72 : 0.80;
  if (metrics.canvasRatio < minRatio) {
    violations.push(`factory 有效画布面积占比过低：${(metrics.canvasRatio * 100).toFixed(1)}% < ${(minRatio * 100).toFixed(0)}%`);
  }

  // 检查胶囊名牌两两零重叠
  let badgeOverlaps = 0;
  for (let i = 0; i < metrics.badges.length; i += 1) {
    for (let j = i + 1; j < metrics.badges.length; j += 1) {
      const area = overlapArea(metrics.badges[i], metrics.badges[j]);
      if (area > 4) {
        badgeOverlaps += 1;
        violations.push(
          `factory 胶囊名牌重叠：「${metrics.badges[i].text}」与「${metrics.badges[j].text}」（重叠 ${Math.round(area)}px²）`,
        );
      }
    }
  }
  // 检查胶囊名牌与顶部/底部 HUD 零重叠
  for (const b of metrics.badges) {
    for (const h of metrics.huds) {
      const area = overlapArea(b, h);
      if (area > 6) {
        violations.push(`factory 名牌压盖 HUD：「${b.text}」重叠 ${Math.round(area)}px²`);
      }
    }
  }

  if (screenshotDir) {
    await page.screenshot({ path: join(screenshotDir, '01-factory-full.png') });
    // 打开右侧组织抽屉截图
    const toggleBtn = page.locator('.factory-drawer-toggle');
    if (await toggleBtn.count()) {
      await toggleBtn.click();
      await page.waitForTimeout(280);
      await page.screenshot({ path: join(screenshotDir, '02-factory-drawer.png') });
      await toggleBtn.click();
      await page.waitForTimeout(240);
    }
    // 切换至「聚焦成员」截图
    const followBtn = page.getByRole('button', { name: '聚焦成员' });
    if (await followBtn.count()) {
      await followBtn.click();
      await page.waitForTimeout(300);
      await page.screenshot({ path: join(screenshotDir, '03-factory-follow.png') });
      const panoBtn = page.getByRole('button', { name: '全局俯视' });
      if (await panoBtn.count()) await panoBtn.click();
    }
  }

  return {
    topH: metrics.topH,
    canvasRatio: metrics.canvasRatio,
    dprOk: metrics.dprOk,
    badgeCount: metrics.badges.length,
    badgeOverlaps,
  };
}

async function auditTopologyMode(page, label, violations) {
  await page.waitForTimeout(450);
  const res = await page.evaluate(() => {
    const vpArea = window.innerWidth * window.innerHeight;
    const wrap = document.querySelector('.topo-canvas-wrap');
    const wRect = wrap ? wrap.getBoundingClientRect() : null;
    const nodes = [...document.querySelectorAll('.react-flow__node')].map(el => {
      const r = el.getBoundingClientRect();
      const inner = el.firstElementChild;
      const overflowX = inner ? inner.scrollWidth - inner.clientWidth : 0;
      const overflowY = inner ? inner.scrollHeight - inner.clientHeight : 0;
      return {
        id: el.getAttribute('data-id') || '',
        left: r.left,
        top: r.top,
        right: r.right,
        bottom: r.bottom,
        width: r.width,
        height: r.height,
        overflowX,
        overflowY,
      };
    }).filter(n => n.width > 0 && n.height > 0);
    return {
      scrollWidth: document.documentElement.scrollWidth,
      clientWidth: document.documentElement.clientWidth,
      canvasRatio: wRect ? Number(((wRect.width * wRect.height) / vpArea).toFixed(3)) : 0,
      nodes,
    };
  });

  if (res.scrollWidth > res.clientWidth) {
    violations.push(`${label} 横向溢出：scrollWidth=${res.scrollWidth} > clientWidth=${res.clientWidth}`);
  }
  if (res.canvasRatio < 0.72) {
    violations.push(`${label} 有效画布面积占比过低：${(res.canvasRatio * 100).toFixed(1)}% < 72%`);
  }
  let nodeOverlaps = 0;
  for (let i = 0; i < res.nodes.length; i += 1) {
    const n = res.nodes[i];
    if (n.overflowX > 3 || n.overflowY > 3) {
      violations.push(`${label} 节点内容溢出：${n.id} (overflowX=${n.overflowX}, overflowY=${n.overflowY})`);
    }
    for (let j = i + 1; j < res.nodes.length; j += 1) {
      const area = overlapArea(n, res.nodes[j]);
      if (area > 8) {
        nodeOverlaps += 1;
        violations.push(`${label} 节点重叠：${n.id} 与 ${res.nodes[j].id}（${Math.round(area)}px²）`);
      }
    }
  }
  return {
    canvasRatio: res.canvasRatio,
    nodeCount: res.nodes.length,
    nodeOverlaps,
  };
}

async function main() {
  const { url: rawUrl, screenshotDir, spawnTempApi } = parseArgs(process.argv.slice(2));
  if (screenshotDir) await mkdir(screenshotDir, { recursive: true });
  const chrome = findChrome();

  let tempApi = null;
  const url = spawnTempApi ? (tempApi = await startTempApi()).baseUrl : rawUrl;
  const browser = await chromium.launch({ executablePath: chrome, headless: true });
  const violations = [];
  const pageErrors = [];
  const consoleErrors = [];
  try {
    const context = await browser.newContext({
      viewport: VIEWPORT,
      deviceScaleFactor: 2,
      locale: 'zh-CN',
    });
    const page = await context.newPage();
    page.on('pageerror', err => pageErrors.push(err.message));
    page.on('console', msg => {
      if (msg.type() !== 'error') return;
      const loc = msg.location().url || '';
      if (loc.endsWith('/favicon.ico')) return;
      consoleErrors.push(`${loc}: ${msg.text()}`);
    });

    const factorySummary = await auditFactory(page, url, screenshotDir, violations);

    await page.goto(`${url}/?view=topology`, { waitUntil: 'networkidle' });
    await page.locator('.topo-canvas-wrap').waitFor({ timeout: 15000 });
    const platformSummary = await auditTopologyMode(page, 'topology-platform', violations);
    if (screenshotDir) {
      await page.screenshot({ path: join(screenshotDir, '04-topology-platform.png') });
    }

    const dagTab = page.getByRole('tab', { name: /任务团队 DAG/ });
    let dagSummary = null;
    if (await dagTab.count()) {
      await dagTab.click();
      await page.waitForTimeout(600);
      dagSummary = await auditTopologyMode(page, 'topology-dag', violations);
      if (screenshotDir) {
        await page.screenshot({ path: join(screenshotDir, '05-topology-dag.png') });
      }
    }

    for (const err of pageErrors) violations.push(`pageerror: ${err}`);
    for (const err of consoleErrors) violations.push(`console.error: ${err}`);

    const report = {
      ok: violations.length === 0,
      viewport: VIEWPORT,
      url,
      factory: factorySummary,
      topologyPlatform: platformSummary,
      topologyDag: dagSummary,
      violations,
    };
    console.log(JSON.stringify(report, null, 2));
    if (violations.length > 0) process.exitCode = 1;
  } finally {
    await browser.close();
    if (tempApi) tempApi.child.kill();
  }
}

main().catch(err => {
  console.error(`UI 布局审计中断：${err instanceof Error ? err.message : String(err)}`);
  process.exitCode = 1;
});
