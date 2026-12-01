/**
 * 跨皮肤 × 跨深浅模式的视觉一致性审计。
 *
 * 单看一种皮肤全绿，不能说明"整站视觉合格"——ACP 有 7 套皮肤，
 * 每套都要在深浅两种模式里满足同一套可读性与对比度要求。
 * 皮肤切换只改视觉属性、不重挂工作区，所以可以在同一页面里切换后重新度量。
 *
 * 只读：不点击任何业务控件，只切皮肤/模式并读计算样式。
 *
 * 用法：node scripts/skin-audit.mjs [--origin URL] [--routes a,b]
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
const ROUTES = (argOf('--routes', 'tasks,settings,library') || '').split(',').map(r => '/' + r.trim().replace(/^\/+/, ''));
const OUT = path.resolve(argOf('--out', path.join(HERE, '..', '.local', 'skin-audit.json')));
const CONFIG = path.join(os.homedir(), '.local/share/aap/mcp/browser_task/local.json');

/** 页面内度量：对比度、可读字号、焦点可见性，全部按当前皮肤计算。 */
const MEASURE = `(() => {
  const lum = (c) => {
    const m = String(c).match(/[\\d.]+/g);
    if (!m || m.length < 3) return null;
    const [r, g, b] = m.slice(0, 3).map(Number).map(v => {
      const s = v / 255;
      return s <= 0.03928 ? s / 12.92 : Math.pow((s + 0.055) / 1.055, 2.4);
    });
    return 0.2126 * r + 0.7152 * g + 0.0722 * b;
  };
  const alpha = (c) => { const m = String(c).match(/[\\d.]+/g); return m && m.length > 3 ? Number(m[3]) : 1; };
  // 逐级向上找不透明背景，避免半透明层导致误判。
  //
  // 关键：不少按钮的背景是 linear-gradient 而不是 backgroundColor。
  // 只读 backgroundColor 会一路穿到页面底色，于是"白字配深棕渐变"
  // 被算成"白字配米色底"，报出 1.1 的假阳性。这里的做法是：
  // 先用 backgroundImage 里的第一个颜色，再退到 backgroundColor。
  const firstColorOf = (image) => {
    if (!image || image === 'none') return null;
    const match = /(rgba?\([^)]+\)|#[0-9a-f]{3,8})/i.exec(image);
    return match ? match[1] : null;
  };
  const bgOf = (el) => {
    let node = el;
    while (node && node !== document.documentElement) {
      const st = getComputedStyle(node);
      const fromImage = firstColorOf(st.backgroundImage);
      if (fromImage && alpha(fromImage) > 0.5) return fromImage;
      if (st.backgroundColor && alpha(st.backgroundColor) > 0.5) return st.backgroundColor;
      node = node.parentElement;
    }
    return getComputedStyle(document.documentElement).backgroundColor || 'rgb(255,255,255)';
  };
  const ratioOf = (fg, bg) => {
    const l1 = lum(fg), l2 = lum(bg);
    if (l1 === null || l2 === null) return null;
    return (Math.max(l1, l2) + 0.05) / (Math.min(l1, l2) + 0.05);
  };

  const lowContrast = [];
  const tinyText = [];
  let checked = 0;
  for (const el of document.querySelectorAll('p,span,a,button,label,h1,h2,h3,h4,li,td,th,input,select,textarea')) {
    const r = el.getBoundingClientRect();
    if (r.width <= 1 || r.height <= 1) continue;
    const text = (el.textContent || '').trim();
    const isField = ['INPUT', 'SELECT', 'TEXTAREA'].includes(el.tagName);
    if (!text && !isField) continue;
    const st = getComputedStyle(el);
    if (st.visibility === 'hidden' || st.display === 'none' || Number(st.opacity) === 0) continue;
    checked += 1;
    const fs = parseFloat(st.fontSize);
    if (fs > 0 && fs < 12) tinyText.push({ tag: el.tagName.toLowerCase(), fs, text: text.slice(0, 24) });
    const ratio = ratioOf(st.color, bgOf(el));
    if (ratio !== null && ratio < 3) {
      lowContrast.push({ tag: el.tagName.toLowerCase(), ratio: Math.round(ratio * 100) / 100, text: text.slice(0, 30), color: st.color });
    }
  }
  const root = document.documentElement;
  return {
    skin: root.getAttribute('data-skin'),
    scheme: root.getAttribute('data-color-scheme'),
    checked,
    lowContrast: lowContrast.slice(0, 10),
    lowContrastCount: lowContrast.length,
    tinyText: tinyText.slice(0, 6),
    tinyTextCount: tinyText.length,
    overflowX: Math.max(0, root.scrollWidth - root.clientWidth),
    bodyText: (document.body.innerText || '').trim().length,
  };
})()`;

const config = await readState(CONFIG);
const selected = selectSession(ORIGIN + '/', 'existing', 'default', config.browserProviders ?? []);
const session = await connectStagehandNative({ ...selected, configFile: CONFIG });
const page = session.page;

// 皮肤目录与 apps/web/public/acp-skin.js 的 AcpSkin.list 保持一致。
// 不从页面里读：这个审计跑在 CDP 夹具上，求值上下文与页面脚本的时序
// 都不稳定，读不到就会整批跳过。列表变动时这里要跟着改——它本来就是
// 一份契约，写死反而更容易在评审时被发现。
const skins = ['porcelain', 'record', 'glass', 'soft', 'cyberpunk', 'terminal', 'hologram'];
console.log('皮肤目录:', skins.join(', '));

const rows = [];
const MIN_CHECKED = 20;   // 少于这个数量说明页面还没渲染出内容，测量结果不可信

for (const route of ROUTES) {
  for (const skin of skins) {
    for (const mode of ['light', 'dark']) {
      // 用 URL 参数切皮肤/模式：acp-skin.js 在首绘前就会读这两个参数并落到
      // data-skin / data-color-scheme 上。直接调 window.AcpSkin 会受到
      // 页面上下文与加载时序的影响，URL 参数是最稳的方式。
      const url = `${ORIGIN}${route}?skin=${encodeURIComponent(skin)}&appearance=${mode}`;
      await page.goto(url, { waitUntil: 'domcontentloaded', timeoutMs: 30_000 });

      // 必须等页面真的渲染出内容再测量。
      // 此前固定 sleep 700ms，dev server 冷编译时会测到一个只有 1 个元素
      // 的空壳——对比度当然是 0 问题，于是"全绿"其实是假绿。
      let m = null;
      for (let attempt = 0; attempt < 20; attempt += 1) {
        await sleep(400);
        m = await page.evaluate(MEASURE).catch(() => null);
        if ((m?.checked ?? 0) >= MIN_CHECKED) break;
      }

      const unrendered = (m?.checked ?? 0) < MIN_CHECKED;
      rows.push({ route, skin, mode, unrendered, ...m });
      const flag = unrendered ? '  <<< 未渲染' : ((m?.lowContrastCount ?? 0) > 0 || (m?.overflowX ?? 0) > 0 ? '  <<<' : '');
      console.log(`${route.padEnd(12)} ${skin.padEnd(10)} ${mode.padEnd(5)} skin=${m?.skin ?? '?'} scheme=${m?.scheme ?? '?'} checked=${String(m?.checked ?? 0).padStart(3)} contrast=${m?.lowContrastCount ?? '?'} tiny=${m?.tinyTextCount ?? '?'} overflowX=${m?.overflowX ?? '?'}${flag}`);
    }
  }
}

// 恢复默认，避免把审计状态留给后续使用
await page.evaluate("window.AcpSkin.set('record'); window.AcpSkin.setMode('system')").catch(() => {});

await fs.mkdir(path.dirname(OUT), { recursive: true });
await fs.writeFile(OUT, JSON.stringify(rows, null, 2));
const bad = rows.filter(r => r.unrendered || (r.lowContrastCount ?? 0) > 0 || (r.overflowX ?? 0) > 0);
console.log(`\n${rows.length} 个组合，${bad.length} 个有问题 · report -> ${OUT}`);
await session.finish().catch(() => {});
process.exit(bad.length === 0 ? 0 : 1);
