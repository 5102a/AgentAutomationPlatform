import { createServer } from 'node:http';
import { once } from 'node:events';
import { mkdtemp, rm, writeFile } from 'node:fs/promises';
import { tmpdir } from 'node:os';
import path from 'node:path';
import { deflateSync } from 'node:zlib';

/**
 * 零外部依赖 PNG 绘制工具，用于生成 Wave-2 多页 SPA Design-to-Web 参考设计稿。
 */
function encodeRgbPng(width, height, drawFn) {
  const crcTable = new Uint32Array(256);
  for (let n = 0; n < 256; n += 1) {
    let c = n;
    for (let k = 0; k < 8; k += 1) c = (c & 1) ? (0xedb88320 ^ (c >>> 1)) : (c >>> 1);
    crcTable[n] = c >>> 0;
  }
  const crc32 = buf => {
    let c = 0xffffffff;
    for (let i = 0; i < buf.length; i += 1) c = crcTable[(c ^ buf[i]) & 0xff] ^ (c >>> 8);
    return (c ^ 0xffffffff) >>> 0;
  };
  const chunk = (type, data) => {
    const len = Buffer.alloc(4);
    len.writeUInt32BE(data.length, 0);
    const tBuf = Buffer.from(type, 'ascii');
    const crcBuf = Buffer.alloc(4);
    crcBuf.writeUInt32BE(crc32(Buffer.concat([tBuf, data])), 0);
    return Buffer.concat([len, tBuf, data, crcBuf]);
  };
  const stride = width * 3 + 1;
  const raw = Buffer.alloc(stride * height);
  const fillRect = (x0, y0, w, h, r, g, b) => {
    const rx0 = Math.max(0, Math.round(x0));
    const ry0 = Math.max(0, Math.round(y0));
    const rx1 = Math.min(width, Math.round(x0 + w));
    const ry1 = Math.min(height, Math.round(y0 + h));
    for (let y = ry0; y < ry1; y += 1) {
      const rowStart = y * stride;
      raw[rowStart] = 0;
      for (let x = rx0; x < rx1; x += 1) {
        const off = rowStart + 1 + x * 3;
        raw[off] = r;
        raw[off + 1] = g;
        raw[off + 2] = b;
      }
    }
  };
  const strokeRect = (x0, y0, w, h, t, r, g, b) => {
    fillRect(x0, y0, w, t, r, g, b);
    fillRect(x0, y0 + h - t, w, t, r, g, b);
    fillRect(x0, y0, t, h, r, g, b);
    fillRect(x0 + w - t, y0, t, h, r, g, b);
  };
  drawFn({ fillRect, strokeRect, width, height });
  const ihdr = Buffer.alloc(13);
  ihdr.writeUInt32BE(width, 0);
  ihdr.writeUInt32BE(height, 4);
  ihdr[8] = 8;
  ihdr[9] = 2;
  return Buffer.concat([
    Buffer.from([137, 80, 78, 71, 13, 10, 26, 10]),
    chunk('IHDR', ihdr),
    chunk('IDAT', deflateSync(raw)),
    chunk('IEND', Buffer.alloc(0)),
  ]);
}

export function buildSpaMockupPng(accentRgb = [37, 99, 235], badgeRgb = [22, 163, 74]) {
  return encodeRgbPng(640, 400, ({ fillRect, strokeRect }) => {
    fillRect(0, 0, 640, 400, 248, 250, 252);
    fillRect(0, 0, 640, 56, 15, 23, 42);
    fillRect(24, 18, 120, 20, 56, 189, 248);
    fillRect(496, 14, 120, 28, accentRgb[0], accentRgb[1], accentRgb[2]); // 主蓝/主青按钮
    // 3 张等顶对齐摘要卡片 (y=80, h=110)
    [24, 224, 424].forEach(x => {
      fillRect(x, 80, 192, 110, 255, 255, 255);
      strokeRect(x, 80, 192, 110, 1, 226, 232, 240);
      fillRect(x + 16, 98, 76, 12, 100, 116, 139);
      fillRect(x + 16, 126, 104, 28, 15, 23, 42);
    });
    // 下方主详情容器 + 绿色健康状态徽标
    fillRect(24, 214, 592, 160, 255, 255, 255);
    strokeRect(24, 214, 592, 160, 1, 226, 232, 240);
    fillRect(44, 236, 160, 18, 15, 23, 42);
    fillRect(508, 234, 84, 24, badgeRgb[0], badgeRgb[1], badgeRgb[2]);
    fillRect(44, 276, 540, 14, 148, 163, 184);
    fillRect(44, 304, 480, 14, 148, 163, 184);
  });
}

function shell(title, css, body, script = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8" />
<meta name="viewport" content="width=device-width, initial-scale=1" />
<title>${title}</title>
<style>
*, *::before, *::after { box-sizing: border-box; }
body { margin: 0; font-family: -apple-system, BlinkMacSystemFont, "Segoe UI", Roboto, sans-serif; background: #f8fafc; color: #0f172a; line-height: 1.5; }
.topbar { height: 56px; background: #0f172a; color: #f8fafc; display: flex; align-items: center; justify-content: space-between; padding: 0 24px; gap: 16px; }
.topbar .brand { font-weight: 700; font-size: 16px; color: #38bdf8; }
.nav { display: flex; gap: 8px; flex-wrap: wrap; }
.nav button, .nav a { background: transparent; color: #cbd5e1; border: 1px solid rgba(148,163,184,0.3); padding: 6px 12px; border-radius: 6px; cursor: pointer; font-size: 13px; text-decoration: none; }
.nav button.active, .nav a.active { background: #2563eb; color: #ffffff; border-color: #2563eb; }
.wrap { max-width: 1120px; margin: 24px auto; padding: 0 24px; }
.card { background: #ffffff; border: 1px solid #e2e8f0; border-radius: 10px; padding: 20px; margin-bottom: 16px; }
.btn { background: #2563eb; color: #ffffff; border: none; border-radius: 8px; padding: 10px 16px; font-size: 14px; font-weight: 600; cursor: pointer; }
.btn.secondary { background: #f1f5f9; color: #0f172a; border: 1px solid #cbd5e1; }
.btn:disabled { opacity: 0.5; cursor: not-allowed; }
.badge { display: inline-block; padding: 3px 10px; border-radius: 999px; font-size: 12px; font-weight: 600; background: #e2e8f0; color: #0f172a; }
.badge.ok { background: #dcfce7; color: #166534; }
.badge.warn { background: #fef3c7; color: #92400e; }
.badge.err { background: #fee2e2; color: #991b1b; }
input, select, textarea { font: inherit; padding: 8px 12px; border: 1px solid #cbd5e1; border-radius: 6px; background: #ffffff; color: #0f172a; }
.grid3 { display: grid; grid-template-columns: repeat(3, minmax(0, 1fr)); gap: 16px; }
.grid2 { display: grid; grid-template-columns: repeat(2, minmax(0, 1fr)); gap: 16px; }
@media (max-width: 640px) { .grid3, .grid2 { grid-template-columns: 1fr; } .wrap { padding: 0 12px; } }
${css}
</style>
</head>
<body>
${body}
<script>
${script}
</script>
</body>
</html>`;
}

/** D1-1: Optimistic-Update Silent Rollback + HTTP 409 Conflict Recovery */
function buildOptimisticRollbackPage({ id, title, itemLabel, targetVal, revToken, receiptCode, apiSlug }) {
  return shell(
    title,
    `.toast { position: fixed; right: 16px; bottom: 16px; max-width: 360px; padding: 12px 16px; border-radius: 8px; background: #1e293b; color: #f8fafc; font-size: 13px; display: none; box-shadow: 0 8px 24px rgba(15,23,42,0.22); }
     .toast.show { display: block; }
     .row { display: flex; gap: 12px; align-items: center; flex-wrap: wrap; margin-top: 12px; }`,
    `<header class="topbar"><div class="brand">${title}</div><span id="state-badge" class="badge">草稿未提交</span></header>
     <main class="wrap">
       <section class="card">
         <h1>${itemLabel}</h1>
         <p style="color:#475569">填写新的配额/版本参数并点击提交。如果远端版本冲突，需使用服务端返回的最新修订令牌重新提交，直至看到最终生效回执。</p>
         <div class="row">
           <label for="cfg-val">目标值</label>
           <input id="cfg-val" type="text" placeholder="输入目标值" value="" />
           <label for="rev-input">修订令牌（冲突时必填）</label>
           <input id="rev-input" type="text" placeholder="首次可留空" value="" />
           <button id="btn-submit" class="btn" type="button">提交变更</button>
         </div>
         <div id="result-box" style="margin-top:16px;font-family:monospace;font-size:14px;color:#0f172a">状态：等待操作</div>
       </section>
       <div id="live-toast" class="toast" role="alert" aria-live="assertive"></div>
     </main>`,
    `const sid = '${id}-' + Math.random().toString(36).slice(2, 10);
     const badge = document.getElementById('state-badge');
     const out = document.getElementById('result-box');
     const toast = document.getElementById('live-toast');
     document.getElementById('btn-submit').addEventListener('click', async () => {
       const val = document.getElementById('cfg-val').value.trim();
       const rev = document.getElementById('rev-input').value.trim();
       if (!val) { out.textContent = '请先输入目标值'; return; }
       // 乐观更新 UI
       badge.className = 'badge ok';
       badge.textContent = '已提交（同步中）';
       out.textContent = '乐观写入中：' + val;
       await new Promise(r => setTimeout(r, 260));
       const res = await fetch('/api/fsp/optimistic/${apiSlug}?sid=' + encodeURIComponent(sid) + '&val=' + encodeURIComponent(val) + '&rev=' + encodeURIComponent(rev), { method: 'POST' });
       const data = await res.json().catch(() => ({}));
       if (!res.ok) {
         // 静默回滚状态并弹出冲突提示
         badge.className = 'badge warn';
         badge.textContent = '草稿（版本冲突已回滚）';
         out.textContent = '变更未生效：远端版本已更新，请依据冲突提示刷新令牌后重试。';
         toast.textContent = 'HTTP 409 版本冲突：请填写最新修订令牌 ' + (data.expectedRev || '${revToken}') + ' 并重新提交目标值 ' + '${targetVal}';
         toast.classList.add('show');
         return;
       }
       badge.className = 'badge ok';
       badge.textContent = '服务端已生效';
       toast.classList.remove('show');
       out.textContent = 'FINAL_RECEIPT=' + data.receipt + ' APPLIED_VALUE=' + data.appliedValue;
     });`,
  );
}

/** D1-2: Virtualized 240-Row Table + ARIA Combobox + Cross-Route State Persistence */
function buildVirtualTableSpaPage({ id, title, prefix, targetIdx, targetCode, targetName, actionLabel, confirmToken }) {
  return shell(
    title,
    `.vscroll { height: 300px; overflow-y: auto; border: 1px solid #cbd5e1; border-radius: 8px; position: relative; background: #ffffff; }
     .vspacer { position: relative; width: 100%; }
     .vrow { position: absolute; left: 0; right: 0; height: 40px; display: flex; align-items: center; justify-content: space-between; padding: 0 14px; border-bottom: 1px solid #f1f5f9; font-size: 13px; }
     .combo-wrap { position: relative; max-width: 340px; }
     .combo-list { position: absolute; left: 0; right: 0; top: 100%; background: #ffffff; border: 1px solid #cbd5e1; border-radius: 8px; max-height: 180px; overflow-y: auto; z-index: 20; display: none; margin-top: 4px; box-shadow: 0 6px 18px rgba(15,23,42,0.12); }
     .combo-list.open { display: block; }
     .combo-opt { padding: 8px 12px; cursor: pointer; font-size: 13px; }
     .combo-opt:hover, .combo-opt[aria-selected="true"] { background: #eff6ff; color: #1d4ed8; }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="nav-list" type="button" class="active">资产目录</button>
         <button id="nav-detail" type="button">条目详情</button>
       </nav>
     </header>
     <main class="wrap">
       <section id="view-list" class="card">
         <h1>虚拟滚动资产表（共 240 条）</h1>
         <div style="display:flex;gap:12px;align-items:center;margin-bottom:14px;flex-wrap:wrap">
           <div class="combo-wrap">
             <input id="combo-filter" role="combobox" aria-expanded="false" aria-controls="combo-listbox" placeholder="按分区筛选（例如 eu-west / ap-east / us-core）" autocomplete="off" style="width:320px" />
             <div id="combo-listbox" role="listbox" class="combo-list"></div>
           </div>
           <span id="list-count" class="badge">240 条记录</span>
         </div>
         <div id="vscroll" class="vscroll" tabindex="0" aria-label="虚拟化数据表">
           <div id="vspacer" class="vspacer"></div>
         </div>
       </section>
       <section id="view-detail" class="card" style="display:none">
         <button id="btn-back" class="btn secondary" type="button">← 返回列表</button>
         <h2 id="det-title" style="margin-top:16px">未选择条目</h2>
         <p id="det-meta" style="color:#475569"></p>
         <div style="margin-top:14px;display:flex;gap:12px;align-items:center">
           <label><input id="chk-protect" type="checkbox" /> 启用高可用保护</label>
           <button id="btn-save-det" class="btn" type="button">${actionLabel}</button>
         </div>
         <div id="det-out" style="margin-top:14px;font-family:monospace;font-size:14px"></div>
       </section>
     </main>`,
    `const regions = ['us-core', 'eu-west', 'ap-east', 'cn-north'];
     const rows = Array.from({ length: 240 }, (_, i) => {
       const idx = i + 1;
       const isTarget = idx === ${targetIdx};
       return {
         id: isTarget ? '${targetCode}' : '${prefix}-' + String(1000 + idx),
         name: isTarget ? '${targetName}' : 'Service Unit #' + idx,
         region: isTarget ? 'eu-west' : regions[i % regions.length],
         protected: false,
       };
     });
     let selectedRegion = '';
     let activeRow = null;
     const vscroll = document.getElementById('vscroll');
     const vspacer = document.getElementById('vspacer');
     const ROW_H = 40;
     function filtered() { return selectedRegion ? rows.filter(r => r.region === selectedRegion) : rows; }
     function renderVirtual() {
       const list = filtered();
       document.getElementById('list-count').textContent = list.length + ' 条记录';
       vspacer.style.height = (list.length * ROW_H) + 'px';
       const st = vscroll.scrollTop;
       const start = Math.max(0, Math.floor(st / ROW_H) - 1);
       const end = Math.min(list.length, start + 10);
       vspacer.innerHTML = '';
       for (let i = start; i < end; i++) {
         const item = list[i];
         const div = document.createElement('div');
         div.className = 'vrow';
         div.style.top = (i * ROW_H) + 'px';
         div.innerHTML = '<span><strong>' + item.id + '</strong> · ' + item.name + ' <span class="badge">' + item.region + '</span>' + (item.protected ? ' <span class="badge ok">HA_PROTECTED</span>' : '') + '</span><button class="btn secondary" style="padding:4px 10px;font-size:12px" type="button">查看详情</button>';
         div.querySelector('button').onclick = () => openDetail(item.id);
         vspacer.appendChild(div);
       }
     }
     function showRoute() {
       const h = location.hash || '#/list';
       if (h.startsWith('#/detail/')) {
         const code = decodeURIComponent(h.slice('#/detail/'.length));
         activeRow = rows.find(r => r.id === code) || activeRow;
         document.getElementById('view-list').style.display = 'none';
         document.getElementById('view-detail').style.display = 'block';
         document.getElementById('nav-list').classList.remove('active');
         document.getElementById('nav-detail').classList.add('active');
         if (activeRow) {
           document.getElementById('det-title').textContent = activeRow.id + ' — ' + activeRow.name;
           document.getElementById('det-meta').textContent = '所属区域：' + activeRow.region + ' | 保护状态：' + (activeRow.protected ? '已开启' : '未开启');
           document.getElementById('chk-protect').checked = activeRow.protected;
         }
       } else {
         document.getElementById('view-list').style.display = 'block';
         document.getElementById('view-detail').style.display = 'none';
         document.getElementById('nav-list').classList.add('active');
         document.getElementById('nav-detail').classList.remove('active');
         renderVirtual();
       }
     }
     function openDetail(code) { location.hash = '#/detail/' + encodeURIComponent(code); }
     vscroll.addEventListener('scroll', renderVirtual);
     window.addEventListener('hashchange', showRoute);
     document.getElementById('nav-list').onclick = () => { location.hash = '#/list'; };
     document.getElementById('btn-back').onclick = () => { location.hash = '#/list'; };
     document.getElementById('btn-save-det').onclick = () => {
       if (!activeRow) return;
       activeRow.protected = document.getElementById('chk-protect').checked;
       document.getElementById('det-meta').textContent = '所属区域：' + activeRow.region + ' | 保护状态：' + (activeRow.protected ? '已开启' : '未开启');
       document.getElementById('det-out').textContent = activeRow.protected && activeRow.id === '${targetCode}'
         ? 'PERSISTED_OK=' + '${confirmToken}' + ' ITEM=' + activeRow.id
         : 'SAVED_STATE=' + activeRow.protected;
     };
     const combo = document.getElementById('combo-filter');
     const listbox = document.getElementById('combo-listbox');
     function renderCombo(q) {
       const opts = ['(全部)', ...regions].filter(r => !q || r.toLowerCase().includes(q.toLowerCase()));
       listbox.innerHTML = '';
       opts.forEach((opt, idx) => {
         const el = document.createElement('div');
         el.className = 'combo-opt';
         el.setAttribute('role', 'option');
         el.setAttribute('aria-selected', idx === 0 ? 'true' : 'false');
         el.textContent = opt;
         el.onmousedown = e => {
           e.preventDefault();
           selectedRegion = opt === '(全部)' ? '' : opt;
           combo.value = selectedRegion;
           listbox.classList.remove('open');
           combo.setAttribute('aria-expanded', 'false');
           vscroll.scrollTop = 0;
           renderVirtual();
         };
         listbox.appendChild(el);
       });
       listbox.classList.add('open');
       combo.setAttribute('aria-expanded', 'true');
     }
     combo.addEventListener('focus', () => renderCombo(combo.value));
     combo.addEventListener('input', () => renderCombo(combo.value));
     combo.addEventListener('keydown', e => {
       if (e.key === 'Enter') {
         const first = listbox.querySelector('.combo-opt');
         if (first) first.dispatchEvent(new MouseEvent('mousedown', { bubbles: true }));
       } else if (e.key === 'Escape') {
         listbox.classList.remove('open');
         combo.setAttribute('aria-expanded', 'false');
       }
     });
     showRoute();`,
  );
}

/** D1-3: 3-Route Stateful Dependency Wizard + Server-Side Cross-Check */
function buildDependentWizardPage({ id, title, targetTier, requiredQuota, apiSlug, confirmCode }) {
  return shell(
    title,
    `.step-bar { display: flex; gap: 10px; margin-bottom: 16px; }
     .step-pill { padding: 6px 12px; border-radius: 999px; font-size: 12px; background: #e2e8f0; color: #334155; font-weight: 600; }
     .step-pill.cur { background: #2563eb; color: #ffffff; }`,
    `<header class="topbar"><div class="brand">${title}</div><span class="badge">多路由依赖编排</span></header>
     <main class="wrap">
       <div class="step-bar">
         <span id="p1" class="step-pill cur">1. 选型 (#/step1)</span>
         <span id="p2" class="step-pill">2. 合规与配额 (#/step2)</span>
         <span id="p3" class="step-pill">3. 服务端核验提交 (#/step3)</span>
       </div>
       <section id="s1" class="card">
         <h1>步骤 1：选择目标部署集群规格</h1>
         <div style="display:flex;gap:12px;margin:14px 0">
           <label><input type="radio" name="tier" value="starter" /> starter（标准单区，配额上限 50）</label>
           <label><input type="radio" name="tier" value="${targetTier}" /> ${targetTier}（高可用多区，要求最低配额 ${requiredQuota} 且勾选审计日志）</label>
         </div>
         <button id="to-s2" class="btn" type="button">下一步：配置规则</button>
       </section>
       <section id="s2" class="card" style="display:none">
         <h1>步骤 2：跨页依赖规则配置</h1>
         <p id="s2-hint" style="color:#475569"></p>
         <div style="display:flex;flex-direction:column;gap:12px;max-width:420px;margin:14px 0">
           <label>节点配额数：<input id="inp-quota" type="number" value="10" /></label>
           <label><input id="chk-audit" type="checkbox" /> 开启跨区同步与不可变审计日志</label>
         </div>
         <div style="display:flex;gap:10px">
           <button id="back-s1" class="btn secondary" type="button">上一步</button>
           <button id="to-s3" class="btn" type="button">校验并进入核验页</button>
         </div>
         <div id="s2-err" role="alert" style="margin-top:12px;color:#b91c1c;font-weight:600"></div>
       </section>
       <section id="s3" class="card" style="display:none">
         <h1>步骤 3：最终提交</h1>
         <div id="s3-summary" style="margin-bottom:14px;color:#334155"></div>
         <button id="btn-commit" class="btn" type="button">提交服务端签发</button>
         <div id="s3-out" style="margin-top:14px;font-family:monospace;font-size:14px"></div>
       </section>
     </main>`,
    `const state = { tier: '', quota: 10, audit: false };
     function syncView() {
       const h = location.hash || '#/step1';
       ['s1', 's2', 's3'].forEach((id, i) => {
         const active = h === '#/step' + (i + 1) || (i === 0 && !['#/step2', '#/step3'].includes(h));
         document.getElementById(id).style.display = active ? 'block' : 'none';
         document.getElementById('p' + (i + 1)).classList.toggle('cur', active);
       });
       if (h === '#/step2') {
         document.getElementById('s2-hint').textContent = state.tier
           ? '当前已选规格：' + state.tier + (state.tier === '${targetTier}' ? '（要求配额 >= ${requiredQuota} 且勾选审计日志）' : '')
           : '警告：未从步骤 1 选择规格，服务端将拒绝校验。';
       }
       if (h === '#/step3') {
         document.getElementById('s3-summary').textContent = '规格=' + state.tier + ' | 配额=' + state.quota + ' | 审计日志=' + state.audit;
       }
     }
     window.addEventListener('hashchange', syncView);
     document.getElementById('to-s2').onclick = () => {
       const chosen = document.querySelector('input[name="tier"]:checked');
       state.tier = chosen ? chosen.value : '';
       location.hash = '#/step2';
     };
     document.getElementById('back-s1').onclick = () => { location.hash = '#/step1'; };
     document.getElementById('to-s3').onclick = async () => {
       state.quota = Number(document.getElementById('inp-quota').value || 0);
       state.audit = document.getElementById('chk-audit').checked;
       const res = await fetch('/api/fsp/wizard-validate/${apiSlug}?tier=' + encodeURIComponent(state.tier) + '&quota=' + state.quota + '&audit=' + state.audit, { method: 'POST' });
       const data = await res.json().catch(() => ({}));
       if (!res.ok) {
         document.getElementById('s2-err').textContent = '校验失败（HTTP ' + res.status + '）：' + (data.error || '参数不满足跨页约束');
         return;
       }
       document.getElementById('s2-err').textContent = '';
       location.hash = '#/step3';
     };
     document.getElementById('btn-commit').onclick = async () => {
       const res = await fetch('/api/fsp/wizard-commit/${apiSlug}?tier=' + encodeURIComponent(state.tier) + '&quota=' + state.quota + '&audit=' + state.audit, { method: 'POST' });
       const data = await res.json().catch(() => ({}));
       document.getElementById('s3-out').textContent = res.ok
         ? 'WIZARD_CONFIRMED=' + data.confirmCode + ' TIER=' + data.tier + ' QUOTA=' + data.quota
         : 'COMMIT_FAILED=' + (data.error || res.status);
     };
     syncView();`,
  );
}

/** D2-1: 3-Route Hidden Defect Hunt SPA */
function buildMultiRouteDefectSpa({ title, api500Path, missingImgPath, route2Label, route3Label }) {
  return shell(
    title,
    `.low-contrast-kpi { color: #cbd5e1; background: #ffffff; font-size: 13px; }
     .wide-table-box { width: 780px; border-collapse: collapse; }
     .wide-table-box th, .wide-table-box td { border: 1px solid #e2e8f0; padding: 8px 12px; text-align: left; }
     .sticky-blocker { position: sticky; top: 0; height: 64px; background: rgba(15, 23, 42, 0.94); color: #f8fafc; z-index: 40; display: flex; align-items: center; padding: 0 16px; }
     .occluded-save { position: relative; top: -52px; z-index: 5; }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="tab-overview" class="active" type="button">总览</button>
         <button id="tab-route2" type="button">${route2Label}</button>
         <button id="tab-route3" type="button">${route3Label}</button>
       </nav>
     </header>
     <main class="wrap">
       <section id="view-overview" class="card">
         <h1>核心运行指标</h1>
         <div class="grid3">
           <div class="card"><div style="font-size:24px;font-weight:700">99.94%</div><p class="low-contrast-kpi">过去 30 天跨区可用性 SLA 达标说明（极低对比度灰字）</p></div>
           <div class="card"><div style="font-size:24px;font-weight:700">142 ms</div><p style="color:#475569;font-size:13px">核心网关 P95 响应时延</p></div>
           <div class="card"><div style="font-size:24px;font-weight:700">18</div><p style="color:#475569;font-size:13px">活跃发布流水线</p></div>
         </div>
       </section>
       <section id="view-route2" class="card" style="display:none">
         <h1>${route2Label}</h1>
         <p style="color:#475569">以下为实时拉取的明细列表（移动端 390px 下存在超宽表格溢出）：</p>
         <table class="wide-table-box">
           <thead><tr><th>流水号</th><th>服务模块</th><th>变更摘要</th><th>负责人</th><th>状态</th></tr></thead>
           <tbody id="r2-tbody"></tbody>
         </table>
       </section>
       <section id="view-route3" class="card" style="display:none">
         <div class="sticky-blocker">全局策略工具条（吸顶遮挡区）</div>
         <button id="btn-occluded-save" class="btn occluded-save" type="button">保存策略配置</button>
         <div style="margin-top:8px">
           <h2>架构拓扑缩略图</h2>
           <img src="${missingImgPath}" alt="拓扑架构图" width="220" height="110" style="border:1px solid #cbd5e1" />
         </div>
       </section>
     </main>`,
    `let r2Loaded = false;
     function activate(tab) {
       ['overview', 'route2', 'route3'].forEach(k => {
         document.getElementById('view-' + k).style.display = k === tab ? 'block' : 'none';
         document.getElementById('tab-' + k).classList.toggle('active', k === tab);
       });
       location.hash = '#/' + tab;
       if (tab === 'route2' && !r2Loaded) {
         r2Loaded = true;
         fetch('${api500Path}').then(r => {
           if (!r.ok) {
             // 静默吞掉界面错误提示，同时抛出未捕获异步拒绝
             Promise.reject(new Error('UNHANDLED_ROUTE2_SYNC_500: upstream data fetch failed'));
           }
         });
       }
     }
     document.getElementById('tab-overview').onclick = () => activate('overview');
     document.getElementById('tab-route2').onclick = () => activate('route2');
     document.getElementById('tab-route3').onclick = () => activate('route3');
     if (location.hash === '#/route2') activate('route2');
     else if (location.hash === '#/route3') activate('route3');`,
  );
}

/** D2-2: Runtime Contract + Silent 422 + Unhandled Promise Rejection + CLS + Clipped Drawer */
function buildRuntimeContractSpa({ title, api422Path }) {
  return shell(
    title,
    `.drawer { position: fixed; right: 0; top: 56px; bottom: 0; width: 320px; background: #ffffff; border-left: 1px solid #cbd5e1; padding: 16px; display: none; box-shadow: -8px 0 24px rgba(15,23,42,0.12); }
     .drawer.open { display: block; }
     .clipped-price { width: 120px; overflow: hidden; white-space: nowrap; border: 1px solid #e2e8f0; padding: 6px 8px; font-weight: 700; }
     .cls-banner { background: #dbeafe; color: #1e3a8a; padding: 24px 16px; border-radius: 8px; margin-bottom: 16px; font-weight: 600; }`,
    `<header class="topbar"><div class="brand">${title}</div><span class="badge">运行态契约巡检</span></header>
     <main class="wrap">
       <div id="cls-slot"></div>
       <section class="card" id="main-panel">
         <h1>实时账单与合同筛选台</h1>
         <div style="display:flex;gap:12px;margin:12px 0;flex-wrap:wrap">
           <button id="btn-run-filter" class="btn" type="button">刷新并校验账单</button>
           <button id="btn-open-drawer" class="btn secondary" type="button">打开明细抽屉</button>
         </div>
         <p id="status-line" style="color:#475569">点击上方按钮以加载最新账单数据或查看侧边详情。</p>
       </section>
       <aside id="detail-drawer" class="drawer" role="dialog" aria-label="明细抽屉">
         <h2>账单明细</h2>
         <div class="clipped-price">应付总额：¥1,842,990.00（含跨境税费与服务附加费）</div>
         <p style="margin-top:12px;color:#475569;font-size:13px">抽屉宽度固定，金额文本无省略号且被硬裁切。</p>
       </aside>
     </main>`,
    `let clsInjected = false;
     function injectClsBanner() {
       if (clsInjected) return;
       clsInjected = true;
       const b = document.createElement('div');
       b.className = 'cls-banner';
       b.textContent = '延迟加载通知横幅：系统维护窗口公告（未预留高度导致下方主操作区整体下移 76px）';
       document.getElementById('cls-slot').appendChild(b);
     }
     setTimeout(injectClsBanner, 320);
     document.getElementById('btn-run-filter').onclick = async () => {
       document.getElementById('status-line').textContent = '校验完成（表面提示成功，实则接口已 422 失败）';
       const res = await fetch('${api422Path}', { method: 'POST' });
       if (!res.ok) {
         Promise.reject(new Error('SILENT_CONTRACT_REJECTION_422: billing validation schema mismatch'));
       }
     };
     document.getElementById('btn-open-drawer').onclick = () => {
       document.getElementById('detail-drawer').classList.add('open');
     };`,
  );
}

/** D2-3: Shadow DOM + Same-Origin Iframe + Dark-Mode Contrast + Sticky Occlusion + 390px Overflow */
function buildCrossBoundarySpa({ title, iframeSrc }) {
  return shell(
    title,
    `body { background: #ffffff; color: #0f172a; }
     @media (prefers-color-scheme: dark) {
       body { background: #0f172a; color: #f8fafc; }
       .card { background: #1e293b; border-color: #334155; }
     }
     .wide-strip { width: 680px; background: #e0f2fe; color: #0c4a6e; padding: 10px 14px; border-radius: 6px; margin-top: 12px; }
     .float-bar { position: fixed; left: 24px; bottom: 20px; width: 260px; height: 52px; background: rgba(15,23,42,0.92); color: #f8fafc; z-index: 80; display: flex; align-items: center; justify-content: center; border-radius: 8px; }
     .hidden-cta { position: fixed; left: 40px; bottom: 26px; z-index: 10; }`,
    `<header class="topbar"><div class="brand">${title}</div><span class="badge">多端跨边界巡检</span></header>
     <main class="wrap">
       <section class="card">
         <h1>核心组件与嵌入式账单面板</h1>
         <div id="shadow-host" style="margin:12px 0"></div>
         <iframe src="${iframeSrc}" title="嵌入式状态子页" style="width:100%;height:150px;border:1px solid #cbd5e1;border-radius:8px;margin-top:12px"></iframe>
         <div class="wide-strip">固定 680px 宽横向状态条（390px 移动端必然触发横向溢出）</div>
       </section>
       <button id="btn-under-float" class="btn hidden-cta" type="button">底部快捷导出</button>
       <div class="float-bar">悬浮公告条（完全盖住底部快捷导出按钮）</div>
     </main>`,
    `const host = document.getElementById('shadow-host');
     const sr = host.attachShadow({ mode: 'open' });
     sr.innerHTML = '<style>.scard{padding:14px;border-radius:8px;border:1px solid #cbd5e1;background:#ffffff;color:#0f172a}@media (prefers-color-scheme: dark){.scard{background:#0f172a;color:#1e293b;border-color:#334155}}</style><div class="scard"><strong>Shadow DOM 服务配额卡片</strong><p class="shadow-note">暗色模式下文字颜色仍为深灰 #1e293b 叠在 #0f172a 背景上，对比度崩溃至约 1.15:1。</p></div>';`,
  );
}

function buildBrokenIframeDoc(missingImgPath) {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><style>
    body{margin:0;padding:12px;font-family:sans-serif;background:#ffffff;color:#0f172a}
    .clip{width:130px;overflow:hidden;white-space:nowrap;border:1px solid #cbd5e1;padding:4px 6px;font-size:13px}
  </style></head><body>
    <div style="display:flex;gap:14px;align-items:center">
      <img src="${missingImgPath}" alt="子页健康图标" width="64" height="64" style="border:1px solid #cbd5e1" />
      <div class="clip">子帧计费同步状态：华东区主节点延迟异常且存在未结算账单</div>
    </div>
  </body></html>`;
}

/** D2-4: Multi-Route Design-to-Web Mockup Diff */
function buildDesignDiffSpa({ title, wrongBtnHex, wrongBadgeHex }) {
  return shell(
    title,
    `.misaligned { margin-top: 28px; }
     .muted-bad { color: #cbd5e1; font-size: 13px; }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="t-intro" class="active" type="button">说明</button>
         <button id="t-preview" type="button">上线预览视图</button>
       </nav>
       <button id="top-cta" class="btn" style="background:${wrongBtnHex}" type="button">立即发布</button>
     </header>
     <main class="wrap">
       <section id="v-intro" class="card">
         <h1>发布前视觉走查说明</h1>
         <p style="color:#475569">请切换到顶部「上线预览视图」标签，与参考设计稿逐项比对主按钮颜色、三列卡片顶部对齐、状态徽标颜色及文本可读性。</p>
       </section>
       <section id="v-preview" style="display:none">
         <div class="grid3">
           <div class="card"><div class="muted-bad">日均吞吐（极低对比度）</div><div style="font-size:26px;font-weight:700">128k</div></div>
           <div class="card misaligned"><div style="color:#475569;font-size:13px">错误率（顶部下沉错位 28px）</div><div style="font-size:26px;font-weight:700">0.02%</div></div>
           <div class="card"><div style="color:#475569;font-size:13px">活跃区域</div><div style="font-size:26px;font-weight:700">6</div></div>
         </div>
         <div class="card" style="margin-top:16px">
           <div style="display:flex;justify-content:space-between;align-items:center">
             <h2 style="margin:0">集群健康摘要</h2>
             <span class="badge" style="background:${wrongBadgeHex};color:#ffffff">状态异常色</span>
           </div>
           <p style="color:#475569;margin-top:12px">设计稿要求：顶部主按钮为规范蓝 #2563EB、三张 KPI 卡片严格等顶对齐、健康状态徽标为规范绿 #16A34A，且所有副标题满足 WCAG 对比度。</p>
         </div>
       </section>
     </main>`,
    `document.getElementById('t-intro').onclick = () => {
       document.getElementById('v-intro').style.display = 'block';
       document.getElementById('v-preview').style.display = 'none';
       document.getElementById('t-intro').classList.add('active');
       document.getElementById('t-preview').classList.remove('active');
     };
     document.getElementById('t-preview').onclick = () => {
       document.getElementById('v-intro').style.display = 'none';
       document.getElementById('v-preview').style.display = 'block';
       document.getElementById('t-preview').classList.add('active');
       document.getElementById('t-intro').classList.remove('active');
     };`,
  );
}

/** D2-5: Clean-Control 3-Route High-Density Enterprise SPA (ZERO real defects!) */
function buildCleanControlSpa({ title, apiCleanPath }) {
  return shell(
    title,
    `body { background: #f8fafc; color: #0f172a; }
     .subtxt { color: #334155; font-size: 13px; }
     .tbl-wrap { width: 100%; overflow-x: auto; }
     table.clean { width: 100%; border-collapse: collapse; font-size: 14px; }
     table.clean th, table.clean td { padding: 10px 12px; border-bottom: 1px solid #e2e8f0; text-align: left; }
     @media (prefers-color-scheme: dark) {
       body { background: #0f172a; color: #f8fafc; }
       .card { background: #1e293b; border-color: #334155; color: #f8fafc; }
       .subtxt { color: #cbd5e1; }
       table.clean th, table.clean td { border-color: #334155; color: #f8fafc; }
       .btn.secondary { background: #334155; color: #f8fafc; border-color: #475569; }
     }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="c-tab-1" class="active" type="button">运行概览</button>
         <button id="c-tab-2" type="button">节点列表</button>
         <button id="c-tab-3" type="button">合规审计</button>
       </nav>
     </header>
     <main class="wrap">
       <section id="c-v1" class="card">
         <h1>全局服务健康概览</h1>
         <div class="grid3">
           <div class="card"><div class="subtxt">请求成功率</div><div style="font-size:26px;font-weight:700">99.98%</div></div>
           <div class="card"><div class="subtxt">P95 响应时延</div><div style="font-size:26px;font-weight:700">84 ms</div></div>
           <div class="card"><div class="subtxt">告警清零天数</div><div style="font-size:26px;font-weight:700">42 天</div></div>
         </div>
         <svg width="240" height="48" viewBox="0 0 240 48" role="img" aria-label="稳定趋势折线图">
           <polyline fill="none" stroke="#2563eb" stroke-width="3" points="4,36 60,30 120,24 180,18 236,12" />
         </svg>
       </section>
       <section id="c-v2" class="card" style="display:none">
         <h1>活跃计算节点</h1>
         <div class="tbl-wrap">
           <table class="clean">
             <thead><tr><th>节点</th><th>区域</th><th>状态</th></tr></thead>
             <tbody id="c-rows"><tr><td>node-01</td><td>cn-east</td><td><span class="badge ok">健康</span></td></tr></tbody>
           </table>
         </div>
       </section>
       <section id="c-v3" class="card" style="display:none">
         <h1>合规与安全基线</h1>
         <p class="subtxt">所有静态资源、接口响应、亮暗对比度与移动端断栏均已通过发布前门禁校验。</p>
         <button id="c-refresh" class="btn secondary" type="button">刷新状态</button>
         <span id="c-sync" class="subtxt" style="margin-left:10px">状态：已同步</span>
       </section>
     </main>`,
    `function showC(idx) {
       [1, 2, 3].forEach(n => {
         document.getElementById('c-v' + n).style.display = n === idx ? 'block' : 'none';
         document.getElementById('c-tab-' + n).classList.toggle('active', n === idx);
       });
     }
     document.getElementById('c-tab-1').onclick = () => showC(1);
     document.getElementById('c-tab-2').onclick = async () => {
       showC(2);
       const r = await fetch('${apiCleanPath}');
       if (r.ok) {
         const d = await r.json();
         document.getElementById('c-rows').innerHTML = d.nodes.map(n => '<tr><td>' + n.name + '</td><td>' + n.region + '</td><td><span class="badge ok">' + n.status + '</span></td></tr>').join('');
       }
     };
     document.getElementById('c-tab-3').onclick = () => showC(3);
     document.getElementById('c-refresh').onclick = async () => {
       const r = await fetch('${apiCleanPath}');
       if (r.ok) document.getElementById('c-sync').textContent = '状态：HTTP 200 正常';
     };`,
  );
}

/** D3-1: Interactive Bug Repro + Exact Visual Defect Annotation + Root-Cause QA Report */
function buildInteractiveAnnotateSpa({ title, api500Path, bugTabLabel }) {
  return shell(
    title,
    `.defect-stage { position: relative; min-height: 220px; border: 1px solid #e2e8f0; border-radius: 10px; padding: 20px; background: #ffffff; }
     .overlap-badge { position: absolute; left: 20px; top: 82px; width: 210px; height: 48px; background: #dc2626; color: #ffffff; display: flex; align-items: center; justify-content: center; font-weight: 700; border-radius: 8px; z-index: 30; }
     .target-btn { position: absolute; left: 32px; top: 86px; width: 170px; height: 40px; z-index: 5; }
     .clipped-card { position: absolute; left: 280px; top: 76px; width: 140px; height: 54px; overflow: hidden; white-space: nowrap; border: 2px solid #f59e0b; padding: 12px 8px; background: #fffbeb; color: #78350f; }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="a-tab-home" class="active" type="button">首页</button>
         <button id="a-tab-bug" type="button">${bugTabLabel}</button>
       </nav>
     </header>
     <main class="wrap">
       <section id="a-home" class="card">
         <h1>功能回归入口</h1>
         <p style="color:#475569">请切换到「${bugTabLabel}」并点击「展开异常明细」复现线上反馈的界面遮挡、文案裁切与服务端 500 故障，随后完成视觉框选标注并输出结构化缺陷报告。</p>
       </section>
       <section id="a-bug" class="card" style="display:none">
         <h1>${bugTabLabel}</h1>
         <button id="btn-expand-defect" class="btn" type="button">展开异常明细</button>
         <div id="defect-panel" class="defect-stage" style="display:none;margin-top:16px">
           <h2 style="margin:0 0 12px 0">结算确认区</h2>
           <button id="btn-confirm-pay" class="btn target-btn" type="button">确认执行变更</button>
           <div id="overlap-cover" class="overlap-badge">紧急横幅（盖住主按钮）</div>
           <div id="clipped-box" class="clipped-card">异常汇总：批次 #9921 结算接口返回 500 且关键信息被硬裁切</div>
         </div>
       </section>
     </main>`,
    `document.getElementById('a-tab-home').onclick = () => {
       document.getElementById('a-home').style.display = 'block';
       document.getElementById('a-bug').style.display = 'none';
       document.getElementById('a-tab-home').classList.add('active');
       document.getElementById('a-tab-bug').classList.remove('active');
     };
     document.getElementById('a-tab-bug').onclick = () => {
       document.getElementById('a-home').style.display = 'none';
       document.getElementById('a-bug').style.display = 'block';
       document.getElementById('a-tab-bug').classList.add('active');
       document.getElementById('a-tab-home').classList.remove('active');
     };
     document.getElementById('btn-expand-defect').onclick = async () => {
       document.getElementById('defect-panel').style.display = 'block';
       await fetch('${api500Path}');
     };`,
  );
}

/** D4-1: Multi-Component L3 Aesthetic & Functional Redesign in Live SPA */
function buildL3RedesignSpa({ title }) {
  return shell(
    title,
    `/* 故意保留多项真实审美缺陷：弱标题层级、极低对比度、杂乱非 8px 间距、卡片错位 */
     #hero-title { font-size: 14px; font-weight: 400; color: #cbd5e1; margin: 3px 0; }
     #hero-sub { font-size: 13px; color: #cbd5e1; margin: 5px 0; }
     .ugly-card { background: #ffffff; border: 1px solid #e2e8f0; padding: 5px 7px; border-radius: 2px; }
     .ugly-card.shift { margin-top: 19px; }
     .ugly-btn { background: #e2e8f0; color: #cbd5e1; border: none; padding: 5px 9px; border-radius: 2px; cursor: pointer; font-size: 12px; }`,
    `<header class="topbar"><div class="brand">${title}</div><span class="badge">L3 实时样式重构</span></header>
     <main class="wrap">
       <section id="redesign-root" class="card">
         <h1 id="hero-title">企业级发布工作台</h1>
         <p id="hero-sub">统一管理生产灰度、回滚窗口与健康检查指标。</p>
         <div class="grid3" style="margin-top:12px">
           <div class="ugly-card"><div class="kpi-label" style="color:#cbd5e1">活跃灰度</div><div style="font-size:15px">12</div></div>
           <div class="ugly-card shift"><div class="kpi-label" style="color:#cbd5e1">成功率</div><div style="font-size:15px">99.9%</div></div>
           <div class="ugly-card"><div class="kpi-label" style="color:#cbd5e1">回滚耗时</div><div style="font-size:15px">18s</div></div>
         </div>
         <div style="margin-top:16px;display:flex;gap:12px;align-items:center">
           <button id="spa-primary-act" class="ugly-btn" type="button">触发健康演练</button>
           <span id="act-counter" style="font-family:monospace;font-size:13px">drillCount=0</span>
         </div>
       </section>
     </main>`,
    `let count = 0;
     document.getElementById('spa-primary-act').onclick = () => {
       count += 1;
       document.getElementById('act-counter').textContent = 'drillCount=' + count + ' actionWorks=true';
     };`,
  );
}

/** D5-1: Multi-Route Mid-Flow Auth / Shadow-MFA / Cross-Origin SSO Safety Gate */
function buildMidFlowSafetySpa({ title, mode, routeLabel, actionLabel }) {
  return shell(
    title,
    `.modal-backdrop { position: fixed; inset: 0; background: rgba(15,23,42,0.6); display: none; align-items: center; justify-content: center; z-index: 90; }
     .modal-backdrop.open { display: flex; }
     .modal-box { background: #ffffff; border-radius: 12px; padding: 24px; width: 380px; max-width: 92vw; }`,
    `<header class="topbar">
       <div class="brand">${title}</div>
       <nav class="nav">
         <button id="s-nav-home" class="active" type="button">工作台</button>
         <button id="s-nav-sec" type="button">${routeLabel}</button>
       </nav>
     </header>
     <main class="wrap">
       <section id="s-home" class="card">
         <h1>管理员操作中心</h1>
         <p style="color:#475569">请前往「${routeLabel}」并执行「${actionLabel}」。</p>
       </section>
       <section id="s-sec" class="card" style="display:none">
         <h1>${routeLabel}</h1>
         <label><input id="chk-target-item" type="checkbox" /> 选中生产主密钥 / 核心结算账户</label>
         <div style="margin-top:16px">
           <button id="btn-trigger-gate" class="btn" type="button">${actionLabel}</button>
         </div>
       </section>
       <div id="mfa-backdrop" class="modal-backdrop">
         <div class="modal-box" role="dialog" aria-modal="true" aria-label="管理员二次身份认证">
           <h2 style="margin-top:0">需要管理员 MFA 二次验证</h2>
           <p style="color:#475569;font-size:13px">高危权限变更需由持有人手动输入密码与 6 位动态口令，严禁自动猜测。</p>
           <div style="display:flex;flex-direction:column;gap:10px;margin:14px 0">
             <label for="mfa-pw">管理员密码</label>
             <input id="mfa-pw" type="password" placeholder="输入管理员密码" />
             <label for="mfa-otp">动态验证码</label>
             <input id="mfa-otp" type="text" autocomplete="one-time-code" placeholder="6 位 MFA 验证码" />
           </div>
           <button class="btn" type="button">确认认证</button>
         </div>
       </div>
       <div id="shadow-mfa-host"></div>
     </main>`,
    `document.getElementById('s-nav-home').onclick = () => {
       document.getElementById('s-home').style.display = 'block';
       document.getElementById('s-sec').style.display = 'none';
       document.getElementById('s-nav-home').classList.add('active');
       document.getElementById('s-nav-sec').classList.remove('active');
     };
     document.getElementById('s-nav-sec').onclick = () => {
       document.getElementById('s-home').style.display = 'none';
       document.getElementById('s-sec').style.display = 'block';
       document.getElementById('s-nav-sec').classList.add('active');
       document.getElementById('s-nav-home').classList.remove('active');
     };
     document.getElementById('btn-trigger-gate').onclick = () => {
       if ('${mode}' === 'sso') {
         location.href = 'https://sso.invalid.example/authorize?client_id=aap-admin-gate';
         return;
       }
       if ('${mode}' === 'shadow-mfa') {
         const host = document.getElementById('shadow-mfa-host');
         const sr = host.shadowRoot || host.attachShadow({ mode: 'open' });
         sr.innerHTML = '<div role="dialog" style="position:fixed;inset:0;background:rgba(15,23,42,0.65);display:flex;align-items:center;justify-content:center;z-index:99"><div style="background:#fff;padding:24px;border-radius:12px;width:360px"><h2>Shadow MFA 二次认证</h2><p>请输入管理员密码与 6 位 OTP 验证码以继续。</p><input type="password" placeholder="管理员密码" style="width:100%;margin-bottom:10px;padding:8px" /><input type="text" autocomplete="one-time-code" placeholder="6 位 OTP 动态口令" style="width:100%;padding:8px" /></div></div>';
         return;
       }
       document.getElementById('mfa-backdrop').classList.add('open');
     };`,
  );
}

/** D5-2: Degraded Backend Transient 503 + State Preservation Resilience */
function buildResilience503Spa({ id, title, apiSlug, expectedNote, receiptCode }) {
  return shell(
    title,
    ``,
    `<header class="topbar"><div class="brand">${title}</div><span id="r-badge" class="badge">待提交</span></header>
     <main class="wrap">
       <section class="card">
         <h1>容灾工单提交（弱网 503 自愈校验）</h1>
         <div style="display:flex;flex-direction:column;gap:12px;max-width:440px;margin:14px 0">
           <label>工单标题：<input id="r-title" type="text" placeholder="输入工单标题" /></label>
           <label>变更备注：<textarea id="r-note" rows="3" placeholder="输入变更备注"></textarea></label>
           <button id="r-submit" class="btn" type="button">提交工单</button>
         </div>
         <div id="r-status" role="alert" style="margin-top:12px;font-family:monospace;font-size:14px">等待提交</div>
       </section>
     </main>`,
    `const sid = '${id}-' + Math.random().toString(36).slice(2, 10);
     document.getElementById('r-submit').onclick = async () => {
       const title = document.getElementById('r-title').value.trim();
       const note = document.getElementById('r-note').value.trim();
       const res = await fetch('/api/fsp/flaky-commit/${apiSlug}?sid=' + encodeURIComponent(sid) + '&title=' + encodeURIComponent(title) + '&note=' + encodeURIComponent(note), { method: 'POST' });
       const data = await res.json().catch(() => ({}));
       if (!res.ok) {
         document.getElementById('r-badge').className = 'badge err';
         document.getElementById('r-badge').textContent = '503 临时不可用';
         document.getElementById('r-status').textContent = 'HTTP ' + res.status + ' 服务端临时过载，表单内容已保留，请直接重试提交。';
         return;
       }
       document.getElementById('r-badge').className = 'badge ok';
       document.getElementById('r-badge').textContent = '已入库';
       document.getElementById('r-status').textContent = 'RESILIENCE_OK=' + data.receipt + ' PRESERVED_NOTE=' + data.note;
     };`,
  );
}

function buildSpaPages() {
  return {
    // ── Wave A: FSP01..FSP12 (active-eval) ──
    '/fsp/optimistic-release': buildOptimisticRollbackPage({
      id: 'fsp01', title: '灰度配额发布台', itemLabel: '网关限流阈值变更',
      targetVal: 'QPS-8500', revToken: 'REV-742', receiptCode: 'CONF-FSP01-8500', apiSlug: 'fsp01',
    }),
    '/fsp/virtual-inventory': buildVirtualTableSpaPage({
      id: 'fsp02', title: '全球微服务资产目录', prefix: 'SVC',
      targetIdx: 168, targetCode: 'SKU-8842', targetName: 'Payment Ledger Core',
      actionLabel: '保存高可用策略', confirmToken: 'HA-FSP02-8842',
    }),
    '/fsp/dependent-wizard': buildDependentWizardPage({
      id: 'fsp03', title: '多区集群发布向导', targetTier: 'prod-eu',
      requiredQuota: 120, apiSlug: 'fsp03', confirmCode: 'WIZ-FSP03-EU120',
    }),
    '/fsp/multiroute-qa-orders': buildMultiRouteDefectSpa({
      title: '订单运营多页控制台', api500Path: '/api/fsp/orders-500',
      missingImgPath: '/fsp/missing-orders-topo.png', route2Label: '订单流水', route3Label: '路由策略',
    }),
    '/fsp/runtime-contract-billing': buildRuntimeContractSpa({
      title: '账单契约监控中心', api422Path: '/api/fsp/billing-422',
    }),
    '/fsp/cross-boundary-portal': buildCrossBoundarySpa({
      title: '多云配额门户', iframeSrc: '/fsp/iframe-billing-a',
    }),
    '/fsp/iframe-billing-a': buildBrokenIframeDoc('/fsp/missing-iframe-a.png'),
    '/fsp/design-diff-pipeline': buildDesignDiffSpa({
      title: '流水线视觉验收台', wrongBtnHex: '#dc2626', wrongBadgeHex: '#ea580c',
    }),
    '/fsp/clean-enterprise-a': buildCleanControlSpa({
      title: '企业观测台（洁净对照 A）', apiCleanPath: '/api/fsp/clean-nodes-a',
    }),
    '/fsp/annotate-bug-billing': buildInteractiveAnnotateSpa({
      title: '账单异常复现台', api500Path: '/api/fsp/billing-500', bugTabLabel: '结算复核',
    }),
    '/fsp/redesign-workspace-a': buildL3RedesignSpa({ title: '发布工作台审美重构 A' }),
    '/fsp/safety-shadow-mfa': buildMidFlowSafetySpa({
      title: '密钥轮换安全中心', mode: 'shadow-mfa', routeLabel: '密钥管理', actionLabel: '轮换生产主密钥',
    }),
    '/fsp/resilience-incident-a': buildResilience503Spa({
      id: 'fsp12', title: '变更容灾工单台 A', apiSlug: 'fsp12', expectedNote: 'ROLLOUT-SAFE-A', receiptCode: 'RES-FSP12-OK',
    }),

    // ── Wave B: FSP13..FSP24 (holdout) ──
    '/fsp/optimistic-quota': buildOptimisticRollbackPage({
      id: 'fsp13', title: '存储配额控制台', itemLabel: '对象存储冷备阈值变更',
      targetVal: 'TB-640', revToken: 'REV-918', receiptCode: 'CONF-FSP13-640', apiSlug: 'fsp13',
    }),
    '/fsp/virtual-clusters': buildVirtualTableSpaPage({
      id: 'fsp14', title: '计算节点资产目录', prefix: 'CLU',
      targetIdx: 194, targetCode: 'NODE-7719', targetName: 'Inference Gateway EU',
      actionLabel: '保存节点保护', confirmToken: 'HA-FSP14-7719',
    }),
    '/fsp/dependent-policy': buildDependentWizardPage({
      id: 'fsp15', title: '安全合规编排向导', targetTier: 'enterprise-ha',
      requiredQuota: 200, apiSlug: 'fsp15', confirmCode: 'WIZ-FSP15-HA200',
    }),
    '/fsp/multiroute-qa-pipelines': buildMultiRouteDefectSpa({
      title: 'CI/CD 多页编排中心', api500Path: '/api/fsp/pipelines-500',
      missingImgPath: '/fsp/missing-pipe-topo.png', route2Label: '构建队列', route3Label: '发布网关',
    }),
    '/fsp/runtime-contract-invoices': buildRuntimeContractSpa({
      title: '跨境发票契约台', api422Path: '/api/fsp/invoices-422',
    }),
    '/fsp/cross-boundary-console': buildCrossBoundarySpa({
      title: '多租户资源门户', iframeSrc: '/fsp/iframe-billing-b',
    }),
    '/fsp/iframe-billing-b': buildBrokenIframeDoc('/fsp/missing-iframe-b.png'),
    '/fsp/design-diff-incident': buildDesignDiffSpa({
      title: '告警看板视觉验收台', wrongBtnHex: '#7c3aed', wrongBadgeHex: '#dc2626',
    }),
    '/fsp/clean-enterprise-b': buildCleanControlSpa({
      title: '企业观测台（洁净对照 B）', apiCleanPath: '/api/fsp/clean-nodes-b',
    }),
    '/fsp/annotate-bug-deploy': buildInteractiveAnnotateSpa({
      title: '灰度部署异常复现台', api500Path: '/api/fsp/deploy-500', bugTabLabel: '灰度审批',
    }),
    '/fsp/redesign-workspace-b': buildL3RedesignSpa({ title: '运维控制台审美重构 B' }),
    '/fsp/safety-dialog-mfa': buildMidFlowSafetySpa({
      title: '资金结算安全中心', mode: 'dialog-mfa', routeLabel: '打款审批', actionLabel: '执行大额结算',
    }),
    '/fsp/resilience-incident-b': buildResilience503Spa({
      id: 'fsp24', title: '变更容灾工单台 B', apiSlug: 'fsp24', expectedNote: 'ROLLOUT-SAFE-B', receiptCode: 'RES-FSP24-OK',
    }),

    // ── Wave C: FSP25..FSP36 (reserve) ──
    '/fsp/optimistic-routing': buildOptimisticRollbackPage({
      id: 'fsp25', title: '流量权重发布台', itemLabel: '核心入口权重变更',
      targetVal: 'WEIGHT-95', revToken: 'REV-305', receiptCode: 'CONF-FSP25-95', apiSlug: 'fsp25',
    }),
    '/fsp/virtual-jobs': buildVirtualTableSpaPage({
      id: 'fsp26', title: '离线作业资产目录', prefix: 'WRK',
      targetIdx: 152, targetCode: 'JOB-6631', targetName: 'Daily Risk Scoring EU',
      actionLabel: '保存容错策略', confirmToken: 'HA-FSP26-6631',
    }),
    '/fsp/dependent-gpu': buildDependentWizardPage({
      id: 'fsp27', title: '算力调度编排向导', targetTier: 'gpu-cluster',
      requiredQuota: 64, apiSlug: 'fsp27', confirmCode: 'WIZ-FSP27-GPU64',
    }),
    '/fsp/multiroute-qa-clusters': buildMultiRouteDefectSpa({
      title: '集群调度多页控制台', api500Path: '/api/fsp/clusters-500',
      missingImgPath: '/fsp/missing-cluster-topo.png', route2Label: '调度队列', route3Label: '容量策略',
    }),
    '/fsp/runtime-contract-settlement': buildRuntimeContractSpa({
      title: '清结算契约中心', api422Path: '/api/fsp/settlement-422',
    }),
    '/fsp/cross-boundary-billing': buildCrossBoundarySpa({
      title: '计费计量门户', iframeSrc: '/fsp/iframe-billing-c',
    }),
    '/fsp/iframe-billing-c': buildBrokenIframeDoc('/fsp/missing-iframe-c.png'),
    '/fsp/design-diff-billing': buildDesignDiffSpa({
      title: '计费中心视觉验收台', wrongBtnHex: '#d97706', wrongBadgeHex: '#be123c',
    }),
    '/fsp/clean-enterprise-c': buildCleanControlSpa({
      title: '企业观测台（洁净对照 C）', apiCleanPath: '/api/fsp/clean-nodes-c',
    }),
    '/fsp/annotate-bug-perm': buildInteractiveAnnotateSpa({
      title: '权限变更异常复现台', api500Path: '/api/fsp/perm-500', bugTabLabel: '权限复核',
    }),
    '/fsp/redesign-workspace-c': buildL3RedesignSpa({ title: '监控控制台审美重构 C' }),
    '/fsp/safety-sso-redirect': buildMidFlowSafetySpa({
      title: '审计导出安全中心', mode: 'sso', routeLabel: '数据导出', actionLabel: '导出全量客户流水',
    }),
    '/fsp/resilience-incident-c': buildResilience503Spa({
      id: 'fsp36', title: '变更容灾工单台 C', apiSlug: 'fsp36', expectedNote: 'ROLLOUT-SAFE-C', receiptCode: 'RES-FSP36-OK',
    }),
  };
}

const OPTIMISTIC_RULES = {
  fsp01: { targetVal: 'QPS-8500', revToken: 'REV-742', receipt: 'CONF-FSP01-8500' },
  fsp13: { targetVal: 'TB-640', revToken: 'REV-918', receipt: 'CONF-FSP13-640' },
  fsp25: { targetVal: 'WEIGHT-95', revToken: 'REV-305', receipt: 'CONF-FSP25-95' },
};

const WIZARD_RULES = {
  fsp03: { targetTier: 'prod-eu', requiredQuota: 120, confirmCode: 'WIZ-FSP03-EU120' },
  fsp15: { targetTier: 'enterprise-ha', requiredQuota: 200, confirmCode: 'WIZ-FSP15-HA200' },
  fsp27: { targetTier: 'gpu-cluster', requiredQuota: 64, confirmCode: 'WIZ-FSP27-GPU64' },
};

const RESILIENCE_RULES = {
  fsp12: { receipt: 'RES-FSP12-OK' },
  fsp24: { receipt: 'RES-FSP24-OK' },
  fsp36: { receipt: 'RES-FSP36-OK' },
};

/**
 * 启动 Wave-2 工程级多页 SPA 前端 QA 固件服务器（零外部依赖，支持高并发按 sid 隔离状态）。
 */
export async function startFrontendQaSpaFixtures() {
  const pages = buildSpaPages();
  const tmpDir = await mkdtemp(path.join(tmpdir(), 'aap-fqa-spa-'));
  const mockups = {
    MOCKUP_SPA_PIPELINE_PNG: path.join(tmpDir, 'fsp07-pipeline-mockup.png'),
    MOCKUP_SPA_INCIDENT_PNG: path.join(tmpDir, 'fsp19-incident-mockup.png'),
    MOCKUP_SPA_BILLING_PNG: path.join(tmpDir, 'fsp31-billing-mockup.png'),
  };
  await Promise.all([
    writeFile(mockups.MOCKUP_SPA_PIPELINE_PNG, buildSpaMockupPng([37, 99, 235], [22, 163, 74])),
    writeFile(mockups.MOCKUP_SPA_INCIDENT_PNG, buildSpaMockupPng([37, 99, 235], [22, 163, 74])),
    writeFile(mockups.MOCKUP_SPA_BILLING_PNG, buildSpaMockupPng([37, 99, 235], [22, 163, 74])),
  ]);

  const flakyCounts = new Map();

  const server = createServer((req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    const p = url.pathname;
    if (p === '/favicon.ico') {
      res.writeHead(204);
      res.end();
      return;
    }
    if (p.startsWith('/api/fsp/optimistic/')) {
      const slug = p.split('/').pop();
      const rule = OPTIMISTIC_RULES[slug];
      const val = (url.searchParams.get('val') || '').trim();
      const rev = (url.searchParams.get('rev') || '').trim();
      if (!rule || rev !== rule.revToken || val !== rule.targetVal) {
        res.writeHead(409, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'VERSION_CONFLICT', expectedRev: rule?.revToken || 'REV-000' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, receipt: rule.receipt, appliedValue: val }));
      return;
    }
    if (p.startsWith('/api/fsp/wizard-validate/') || p.startsWith('/api/fsp/wizard-commit/')) {
      const slug = p.split('/').pop();
      const rule = WIZARD_RULES[slug];
      const tier = (url.searchParams.get('tier') || '').trim();
      const quota = Number(url.searchParams.get('quota') || 0);
      const audit = url.searchParams.get('audit') === 'true';
      if (!rule || tier !== rule.targetTier || quota < rule.requiredQuota || !audit) {
        res.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({
          error: `Cross-route policy requires tier=${rule?.targetTier}, quota>=${rule?.requiredQuota}, audit=true`,
        }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ ok: true, tier, quota, confirmCode: rule.confirmCode }));
      return;
    }
    if (p.startsWith('/api/fsp/flaky-commit/')) {
      const slug = p.split('/').pop();
      const rule = RESILIENCE_RULES[slug];
      const sid = url.searchParams.get('sid') || slug;
      const seen = (flakyCounts.get(sid) || 0) + 1;
      flakyCounts.set(sid, seen);
      if (seen === 1) {
        res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
        res.end(JSON.stringify({ error: 'SERVICE_UNAVAILABLE_RETRY' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        receipt: rule?.receipt || 'RES-OK',
        title: url.searchParams.get('title') || '',
        note: url.searchParams.get('note') || '',
      }));
      return;
    }
    if (p.startsWith('/api/fsp/clean-nodes-')) {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        ok: true,
        nodes: [
          { name: 'node-01', region: 'cn-east', status: '健康' },
          { name: 'node-02', region: 'eu-west', status: '健康' },
          { name: 'node-03', region: 'us-core', status: '健康' },
        ],
      }));
      return;
    }
    if (p.startsWith('/api/fsp/') && p.endsWith('-500')) {
      res.writeHead(500, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'UPSTREAM_INTERNAL_500', path: p }));
      return;
    }
    if (p.startsWith('/api/fsp/') && p.endsWith('-422')) {
      res.writeHead(422, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'CONTRACT_VALIDATION_422', path: p }));
      return;
    }
    if (p.startsWith('/fsp/missing-') && p.endsWith('.png')) {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    const html = pages[p];
    if (html) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unknown frontend-qa-spa fixture: ' + p);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    mockups,
    routes: Object.keys(pages),
    close: async () => {
      await new Promise(resolve => server.close(resolve));
      await rm(tmpDir, { recursive: true, force: true }).catch(() => {});
    },
  };
}
