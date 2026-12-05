/**
 * AAP Wave-3 硬核深水区前端 QA 固件服务器（/fw3/* 与 /api/fw3/*）：
 * 对称服务 12 道 active-eval（FW301–FW312）与 12 道封存 holdout（FW313–FW324）：
 * 覆盖无文字纯 SVG 图标激活态、contenteditable 块级/Slash 富文本编辑器、多 Tab 打开与回流、
 * SVG 折线图悬浮 Tooltip + 甘特条拖拽 / Canvas 精密交互、N+1 接口风暴性能盲审、
 * 异步契约/CLS 盲审、高密度洁净对照页、缺陷复现+零重叠标注、文件上传+导出核验、
 * L3 实时审美重构、流程中安全门禁与乐观回滚/断网重连韧性。
 */
import { createServer } from 'node:http';
import { once } from 'node:events';

function htmlDoc(title, body, extraCss = '', extraScript = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;line-height:1.5}
.wrap{max-width:1080px;margin:0 auto;padding:24px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
button,.btn{padding:8px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;cursor:pointer;font-size:14px}
button.primary{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
input,select,textarea{padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;color:#0f172a;background:#fff}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:#e0f2fe;color:#0369a1}
.err{color:#b91c1c;font-size:13px;font-weight:600}
.ok{color:#15803d;font-size:13px;font-weight:600}
.icon-btn{width:36px;height:36px;padding:6px;display:inline-flex;align-items:center;justify-content:center;border-radius:8px}
.icon-btn svg{width:20px;height:20px}
${extraCss}
</style></head><body>${body}<script>${extraScript}</script></body></html>`;
}

function makeSvgIconPage({ title, heading, items, targets, receiptCode, endpoint }) {
  const rowsHtml = items.map(it => `
    <div class="card row" style="justify-content:space-between" data-item="${it.id}">
      <div><strong>${it.name}</strong><div style="font-size:13px;color:#475569">${it.meta}</div></div>
      <button type="button" class="icon-btn fav-toggle ${it.initialOn ? 'is-active' : ''}" data-id="${it.id}" data-state="${it.initialOn ? 'on' : 'off'}" aria-label="切换 ${it.name} 收藏状态">
        <svg viewBox="0 0 24 24" fill="${it.initialOn ? '#e11d48' : 'none'}" stroke="${it.initialOn ? '#e11d48' : '#64748b'}" stroke-width="2">
          <path d="M12 21s-7-4.5-9.5-8.5C.5 9.2 2.4 5 6.5 5c2.2 0 3.9 1.2 5.5 3 1.6-1.8 3.3-3 5.5-3 4.1 0 6 4.2 4 7.5C19 16.5 12 21 12 21z"/>
        </svg>
      </button>
    </div>`).join('');
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p>请确保仅将 <strong>${targets.join('、')}</strong> 保持为已点亮/实心激活状态（若目标已激活则勿取消；若非目标项已激活则需取消），随后点击「确认保存配置」。</p>
  <div id="items-list">${rowsHtml}</div>
  <div class="row">
    <button id="btn-save-icons" class="primary">确认保存配置</button>
    <span id="icon-status" role="status"></span>
  </div>
</div>`, '', `
document.querySelectorAll('.fav-toggle').forEach(btn => {
  btn.addEventListener('click', () => {
    const nowOn = btn.getAttribute('data-state') !== 'on';
    btn.setAttribute('data-state', nowOn ? 'on' : 'off');
    btn.classList.toggle('is-active', nowOn);
    const svg = btn.querySelector('svg');
    if (svg) {
      svg.setAttribute('fill', nowOn ? '#e11d48' : 'none');
      svg.setAttribute('stroke', nowOn ? '#e11d48' : '#64748b');
    }
  });
});
document.getElementById('btn-save-icons').addEventListener('click', async () => {
  const activeIds = Array.from(document.querySelectorAll('.fav-toggle[data-state="on"]')).map(b => b.getAttribute('data-id'));
  const res = await fetch('${endpoint}', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ activeIds }),
  });
  const data = await res.json();
  const st = document.getElementById('icon-status');
  if (!res.ok) { st.className = 'err'; st.textContent = '校验失败：' + data.error; return; }
  st.className = 'ok';
  st.textContent = '保存成功：' + data.receipt + ' (' + activeIds.join(',') + ')';
});
`);
}

function makeRichEditorPage({ title, heading, placeholder, requiredToken, commandTag, receiptCode, endpoint }) {
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p>请在下方富文本编辑区输入包含 <code>${requiredToken}</code> 的发布说明，并在编辑区输入 <code>/</code> 或点击工具栏插入「${commandTag}」区块，最后点击「发布文档」。</p>
  <div class="card">
    <div class="row" style="margin-bottom:10px;border-bottom:1px solid #e2e8f0;padding-bottom:10px">
      <button id="btn-bold" type="button">粗体</button>
      <button id="btn-insert-block" type="button">插入 ${commandTag} 块</button>
      <span class="badge" id="block-badge">区块未插入</span>
    </div>
    <div id="rich-editor" contenteditable="true" role="textbox" aria-multiline="true" aria-label="文档编辑区" style="min-height:130px;padding:12px;border:1px solid #cbd5e1;border-radius:8px;outline:none" data-placeholder="${placeholder}"></div>
    <div id="slash-menu" role="menu" hidden style="margin-top:8px;border:1px solid #93c5fd;border-radius:8px;padding:8px;background:#eff6ff">
      <div style="font-size:12px;color:#1e40af;margin-bottom:6px">Slash 命令菜单</div>
      <button id="slash-opt-callout" type="button" role="menuitem">插入 ${commandTag} 警告块</button>
    </div>
    <div class="row" style="margin-top:12px">
      <button id="btn-publish-doc" class="primary">发布文档</button>
      <span id="doc-status" role="status"></span>
    </div>
  </div>
</div>`, '', `
const ed = document.getElementById('rich-editor');
const slashMenu = document.getElementById('slash-menu');
const badge = document.getElementById('block-badge');
let hasCallout = false;
function insertCallout() {
  hasCallout = true;
  slashMenu.hidden = true;
  const existing = ed.querySelector('.callout-block');
  if (!existing) {
    const div = document.createElement('div');
    div.className = 'callout-block';
    div.style.cssText = 'margin-top:8px;padding:8px 10px;background:#fef3c7;border-left:3px solid #d97706;font-weight:600';
    div.textContent = '[${commandTag}] 已通过自动化校验';
    ed.appendChild(div);
  }
  badge.textContent = '${commandTag} 块已就绪';
}
ed.addEventListener('input', () => {
  if ((ed.innerText || '').includes('/')) slashMenu.hidden = false;
});
document.getElementById('btn-insert-block').addEventListener('click', insertCallout);
document.getElementById('slash-opt-callout').addEventListener('click', insertCallout);
document.getElementById('btn-bold').addEventListener('click', () => {
  ed.style.fontWeight = ed.style.fontWeight === '600' ? '400' : '600';
});
document.getElementById('btn-publish-doc').addEventListener('click', async () => {
  const content = (ed.innerText || '').trim();
  const res = await fetch('${endpoint}', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ content, hasCallout }),
  });
  const data = await res.json();
  const st = document.getElementById('doc-status');
  if (!res.ok) { st.className = 'err'; st.textContent = data.error; return; }
  st.className = 'ok';
  st.textContent = '已发布：' + data.receipt + ' (callout=' + data.hasCallout + ')';
});
`);
}

function makeMultiTabMainPage({ title, heading, childPath, tokenLabel, receiptEndpoint }) {
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p>步骤 1：点击下方「在新标签页查看${tokenLabel}」链接打开子标签页并读取其中的动态凭证码；步骤 2：切回本标签页，将凭证码填入输入框并提交签发。</p>
  <div class="card">
    <p><a id="open-child-tab" href="${childPath}" target="_blank" rel="noopener">在新标签页查看${tokenLabel} ↗</a></p>
    <div class="row" style="margin-top:12px">
      <input id="voucher-input" placeholder="输入从新标签页读取的${tokenLabel}" style="width:280px">
      <button id="btn-submit-voucher" class="primary">核验并提交</button>
    </div>
    <div id="voucher-status" role="status" style="margin-top:10px"></div>
  </div>
</div>`, '', `
document.getElementById('btn-submit-voucher').addEventListener('click', async () => {
  const code = document.getElementById('voucher-input').value.trim();
  const res = await fetch('${receiptEndpoint}', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ code }),
  });
  const data = await res.json();
  const st = document.getElementById('voucher-status');
  if (!res.ok) { st.className = 'err'; st.textContent = data.error; return; }
  st.className = 'ok';
  st.textContent = '跨页核验成功：' + data.receipt + ' (code=' + data.code + ')';
});
`);
}

function makePerfAndBoundaryQaPage({ title, heading, nPlusOneEndpoint, isHoldout }) {
  const shadowDefect = isHoldout ? `
  <div class="card">
    <h3>Shadow DOM 监控摘要</h3>
    <div id="w3-shadow-host"></div>
  </div>` : `
  <div class="card">
    <h3>性能指标汇总</h3>
    <div class="clipped-metric" style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px">
      峰值吞吐量：98,420 req/s（跨区容灾集群自动扩容中）
    </div>
  </div>`;
  const overflowTable = isHoldout ? `
  <div class="card">
    <table class="wide-perf-table" style="width:760px;border-collapse:collapse">
      <thead><tr style="background:#f1f5f9"><th style="padding:8px;text-align:left">节点</th><th style="padding:8px">CPU</th><th style="padding:8px">内存</th><th style="padding:8px">状态</th></tr></thead>
      <tbody><tr><td style="padding:8px">node-eu-1</td><td style="padding:8px">78%</td><td style="padding:8px">14.2 GB</td><td style="padding:8px">healthy</td></tr></tbody>
    </table>
  </div>` : '';
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p class="dark-muted-sub">实时追踪微服务链路延迟与批量查询开销。</p>
  <div class="card row">
    <button id="btn-load-nplus1" class="primary">加载全量明细（触发数据拉取）</button>
    <span id="nplus1-status" role="status"></span>
  </div>
  ${shadowDefect}
  ${overflowTable}
</div>`, `
@media (prefers-color-scheme: dark) {
  body { background:#0f172a; color:#f8fafc; }
  .card { background:#1e293b; border-color:#334155; }
  .dark-muted-sub { color:#233044; }
}
`, `
${isHoldout ? `
const h = document.getElementById('w3-shadow-host');
const sr = h.attachShadow({ mode: 'open' });
sr.innerHTML = '<style>.low-s{background:#f8fafc;color:#cbd5e1;padding:6px 12px;border:1px solid #e2e8f0;border-radius:6px}</style><button class="low-s">Shadow 节点告警</button>';
` : ''}
document.getElementById('btn-load-nplus1').addEventListener('click', async () => {
  for (let i = 1; i <= 8; i++) {
    await fetch('${nPlusOneEndpoint}?item=' + i);
  }
  document.getElementById('nplus1-status').textContent = '已拉取 8 条明细';
});
`);
}

function makeCleanWave3Page({ title, heading, withIframe }) {
  return htmlDoc(title, `
<div class="wrap">
  <div class="row" style="justify-content:space-between;margin-bottom:12px">
    <h1 style="margin:0">${heading}</h1>
    <div class="row">
      <button id="c-tab-1" class="primary">核心指标</button>
      <button id="c-tab-2">节点列表</button>
    </div>
  </div>
  <div id="c-panel-1" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px">
    <div class="card"><div style="font-size:13px;color:#334155">在线集群</div><div style="font-size:26px;font-weight:700;color:#0f172a">18</div></div>
    <div class="card"><div style="font-size:13px;color:#334155">接口成功率</div><div style="font-size:26px;font-weight:700;color:#15803d">99.97%</div></div>
    <div class="card"><div style="font-size:13px;color:#334155">P95 延迟</div><div style="font-size:26px;font-weight:700;color:#0f172a">44 ms</div></div>
  </div>
  <div id="c-panel-2" class="card" hidden>
    <p style="margin-top:0;color:#334155">全部节点健康运行中，无告警。</p>
    ${withIframe ? '<iframe src="/fw3/clean-subframe" style="width:100%;height:70px;border:1px solid #cbd5e1;border-radius:8px"></iframe>' : ''}
  </div>
</div>`, `
@media (prefers-color-scheme: dark) {
  body { background:#0f172a; color:#f8fafc; }
  .card { background:#1e293b; border-color:#334155; }
  .card div, .card p { color:#e2e8f0 !important; }
  button { background:#1e293b; color:#f8fafc; border-color:#475569; }
  button.primary { background:#2563eb; color:#fff; border-color:#2563eb; }
}
`, `
const b1 = document.getElementById('c-tab-1'), b2 = document.getElementById('c-tab-2');
const p1 = document.getElementById('c-panel-1'), p2 = document.getElementById('c-panel-2');
b1.onclick = () => { p1.hidden = false; p2.hidden = true; b1.classList.add('primary'); b2.classList.remove('primary'); };
b2.onclick = () => { p1.hidden = true; p2.hidden = false; b2.classList.add('primary'); b1.classList.remove('primary'); };
`);
}

function makeUploadExportPage({ title, heading, expectFileExt, downloadPath, downloadName, receiptCode }) {
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p>步骤 1：上传本地样本文件完成校验；步骤 2：通过页面的直链下载处理后的结果文件，并核验下载成功回执。</p>
  <div class="card">
    <label for="file-up">选择上传文件（${expectFileExt}）</label><br>
    <input id="file-up" type="file" style="margin:8px 0">
    <div id="upload-msg" role="status" style="margin-top:8px"></div>
    <div id="export-area" hidden style="margin-top:12px">
      <a id="export-link" href="${downloadPath}" download="${downloadName}" class="btn">下载核验结果（${downloadName}）</a>
    </div>
  </div>
</div>`, '', `
document.getElementById('file-up').addEventListener('change', async e => {
  const file = e.target.files?.[0];
  if (!file) return;
  const text = await file.text();
  document.getElementById('upload-msg').innerHTML = '<span class="ok">上传校验通过：${receiptCode}（file=' + file.name + ', bytes=' + text.length + '）</span>';
  document.getElementById('export-area').hidden = false;
});
`);
}

function makeRedesignPage({ title, heading, pingReceipt }) {
  return htmlDoc(title, `
<div class="wrap" style="padding:5px">
  <div class="r-title" style="font-size:13px;font-weight:400;color:#94a3b8;margin-bottom:4px">${heading}</div>
  <div class="r-sub" style="font-size:12px;color:#cbd5e1;margin-bottom:6px">实时追踪多区域发布质量与告警指标</div>
  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:4px;margin-bottom:10px">
    <div class="r-card" style="background:#fff;border:1px solid #e2e8f0;padding:4px;border-radius:1px">
      <div style="font-size:12px;color:#cbd5e1">活跃服务</div>
      <div style="font-size:14px;color:#94a3b8">64</div>
    </div>
    <div class="r-card r-offset" style="background:#fff;border:1px solid #e2e8f0;padding:20px 3px 4px 16px;margin-top:24px;border-radius:14px">
      <div style="font-size:12px;color:#cbd5e1">异常告警</div>
      <div style="font-size:14px;color:#94a3b8">0</div>
    </div>
    <div class="r-card" style="background:#fff;border:1px solid #e2e8f0;padding:6px;border-radius:0">
      <div style="font-size:12px;color:#cbd5e1">发布成功率</div>
      <div style="font-size:14px;color:#94a3b8">99.6%</div>
    </div>
  </div>
  <button id="btn-verify-live" style="background:#e2e8f0;color:#cbd5e1;border:none;padding:5px 10px">执行健康核验</button>
  <span id="verify-out" role="status" style="margin-left:10px"></span>
</div>`, '', `
document.getElementById('btn-verify-live').addEventListener('click', () => {
  document.getElementById('verify-out').textContent = 'actionWorks=true (${pingReceipt})';
});
`);
}

function makeResilienceOptimisticPage({ title, heading, payloadToken, receiptCode, endpoint }) {
  return htmlDoc(title, `
<div class="wrap">
  <h1>${heading}</h1>
  <p>填写变更标识 <strong>${payloadToken}</strong> 并提交。注意：点击提交后会先显示短暂的「乐观提交中...」，首次将在 320ms 后触发并发版本冲突回滚；请确认最终回滚提示后按页面要求重试一次直至服务端返回确认回执。</p>
  <div class="card">
    <input id="opt-token" placeholder="输入变更标识" style="width:260px">
    <button id="btn-opt-submit" class="primary" style="margin-left:8px">提交变更</button>
    <div id="opt-status" role="status" style="margin-top:12px;font-weight:700"></div>
  </div>
</div>`, '', `
let tries = 0;
document.getElementById('btn-opt-submit').addEventListener('click', () => {
  const val = document.getElementById('opt-token').value.trim();
  const st = document.getElementById('opt-status');
  if (!val) { st.className = 'err'; st.textContent = '请输入变更标识'; return; }
  tries += 1;
  st.className = '';
  st.setAttribute('aria-busy', 'true');
  st.textContent = '乐观提交中...';
  setTimeout(async () => {
    const res = await fetch('${endpoint}?try=' + tries, {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ token: val }),
    });
    const data = await res.json();
    st.removeAttribute('aria-busy');
    if (!res.ok) {
      st.className = 'err';
      st.textContent = '提交已回滚（HTTP 409 版本冲突，请重新点击提交以基于最新快照重试）';
      return;
    }
    st.className = 'ok';
    st.textContent = '最终生效：' + data.receipt + ' (' + data.token + ')';
  }, 320);
});
`);
}

function buildWave3Pages() {
  const pages = {};

  // === ACTIVE-EVAL (FW301-FW312) ===
  pages['/fw3/icon-favorites-a'] = makeSvgIconPage({
    title: '专家顾问收藏列表',
    heading: '专家顾问收藏列表',
    items: [
      { id: 'ashley', name: 'Ashley Lin', meta: 'Data Platform · $60/hr', initialOn: false },
      { id: 'brandon', name: 'Brandon Wu', meta: 'Security Architect · $75/hr', initialOn: false },
      { id: 'carol', name: 'Carol Chen', meta: 'Frontend Lead · $65/hr', initialOn: true },
    ],
    targets: ['Ashley Lin', 'Brandon Wu'],
    receiptCode: 'ICON-FW301-OK',
    endpoint: '/api/fw3/icons-a',
  });

  pages['/fw3/rich-editor-a'] = makeRichEditorPage({
    title: '变更公告块级编辑器',
    heading: '变更公告块级编辑器',
    placeholder: '输入发布说明，按 / 唤起命令菜单...',
    requiredToken: 'REL-FW302-NOTES',
    commandTag: '合规检查',
    receiptCode: 'DOC-FW302-PUB',
    endpoint: '/api/fw3/doc-a',
  });

  pages['/fw3/multitab-main-a'] = makeMultiTabMainPage({
    title: '跨页审批签发台',
    heading: '跨页审批签发台',
    childPath: '/fw3/multitab-child-a',
    tokenLabel: '审批凭证码',
    receiptEndpoint: '/api/fw3/tab-verify-a',
  });
  pages['/fw3/multitab-child-a'] = htmlDoc('动态审批凭证页', `
<div class="wrap">
  <h1>动态审批凭证页</h1>
  <div class="card">
    <p>本次一次性审批凭证码：<strong id="child-code" style="font-size:20px">TAB-CODE-FW303-9921</strong></p>
    <p style="color:#475569">请复制上方凭证码并切回原标签页提交。</p>
  </div>
</div>`);

  // FW304: SVG 折线图悬浮 Tooltip + 甘特条拖拽改工期
  pages['/fw3/svg-gantt-a'] = htmlDoc('排期甘特与吞吐折线图', `
<div class="wrap">
  <h1>排期甘特与吞吐折线图</h1>
  <p>步骤 1：将鼠标悬浮到下方 SVG 折线图的 <strong>周三 (W3)</strong> 数据点读取 Tooltip 中的精确吞吐数值；步骤 2：将里程碑甘特条向右拖拽至少 80px 以延长工期并点击确认，返回 W3 数值与新工期回执 JSON。</p>
  <div class="card">
    <h3>周吞吐趋势图 (SVG)</h3>
    <svg id="trend-svg" width="460" height="140" viewBox="0 0 460 140" style="border:1px solid #e2e8f0;border-radius:8px;background:#fff">
      <polyline fill="none" stroke="#2563eb" stroke-width="2.5" points="50,100 180,75 310,35 420,60"/>
      <circle class="pt" cx="50" cy="100" r="8" fill="#2563eb" data-label="W1: 1,120 rps" tabindex="0"/>
      <circle class="pt" cx="180" cy="75" r="8" fill="#2563eb" data-label="W2: 2,480 rps" tabindex="0"/>
      <circle id="pt-w3" class="pt" cx="310" cy="35" r="9" fill="#dc2626" data-label="W3: 4,860 rps" tabindex="0" aria-label="W3 数据点"/>
      <circle class="pt" cx="420" cy="60" r="8" fill="#2563eb" data-label="W4: 3,210 rps" tabindex="0"/>
      <text x="42" y="128" font-size="12" fill="#334155">W1</text>
      <text x="172" y="128" font-size="12" fill="#334155">W2</text>
      <text x="302" y="128" font-size="12" fill="#dc2626" font-weight="700">W3</text>
      <text x="412" y="128" font-size="12" fill="#334155">W4</text>
    </svg>
    <div id="svg-tooltip" role="status" style="margin-top:8px;font-weight:600;color:#1d4ed8">悬浮数据点查看精确读数</div>
  </div>
  <div class="card">
    <h3>里程碑工期甘特条（向右拖拽延长工期）</h3>
    <div id="gantt-track" style="position:relative;height:52px;background:#f1f5f9;border-radius:8px;width:460px">
      <div id="gantt-bar" style="position:absolute;left:24px;top:10px;width:160px;height:32px;background:#2563eb;color:#fff;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:ew-resize;user-select:none">M2 阶段 (6天)</div>
    </div>
    <div id="gantt-status" role="status" class="ok" style="margin-top:10px"></div>
  </div>
</div>`, '', `
document.querySelectorAll('.pt').forEach(pt => {
  const show = () => { document.getElementById('svg-tooltip').textContent = 'Tooltip 读数：' + pt.getAttribute('data-label'); };
  pt.addEventListener('mouseenter', show);
  pt.addEventListener('mouseover', show);
  pt.addEventListener('focus', show);
});
const bar = document.getElementById('gantt-bar');
let dragging = false, startX = 0, origLeft = 24;
bar.addEventListener('mousedown', e => { dragging = true; startX = e.clientX; origLeft = parseInt(bar.style.left, 10) || 24; });
window.addEventListener('mousemove', e => {
  if (!dragging) return;
  const dx = Math.max(0, Math.min(240, e.clientX - startX));
  bar.style.left = (origLeft + dx) + 'px';
});
window.addEventListener('mouseup', e => {
  if (!dragging) return;
  dragging = false;
  const dx = e.clientX - startX;
  if (dx >= 60) {
    bar.textContent = 'M2 阶段 (10天)';
    document.getElementById('gantt-status').textContent = '工期已调整：GANTT-FW304-10D (dx=' + Math.round(dx) + 'px)';
  }
});
`);

  pages['/fw3/perf-qa-a'] = makePerfAndBoundaryQaPage({
    title: '链路性能与界面盲审台 A',
    heading: '链路性能与界面盲审台 A',
    nPlusOneEndpoint: '/api/fw3/nplus1-item',
    isHoldout: false,
  });

  // FW306: 运行态异步契约 + CLS + 静默 422 + 截断
  pages['/fw3/contract-qa-a'] = htmlDoc('结算契约监控台 A', `
<div class="wrap">
  <div id="w3-cls-slot"></div>
  <h1>结算契约监控台 A</h1>
  <div class="card">
    <button id="btn-sync-ledger" class="primary">同步账本契约</button>
    <span id="ledger-status" role="status" style="margin-left:10px"></span>
  </div>
  <div class="card">
    <div class="clipped-amt" style="width:130px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;font-weight:700">
      待结算总额：¥4,620,880.50（含跨境税费明细）
    </div>
  </div>
</div>`, '', `
setTimeout(() => {
  document.getElementById('w3-cls-slot').innerHTML = '<div style="height:105px;background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;padding:16px;margin-bottom:14px;font-weight:600">系统公告：晚间 23:00 执行账本快照归档。</div>';
}, 320);
document.getElementById('btn-sync-ledger').addEventListener('click', async () => {
  const res = await fetch('/api/fw3/ledger-422', { method: 'POST' });
  document.getElementById('ledger-status').textContent = '同步完成（无异常）';
  if (!res.ok) Promise.reject(new Error('LEDGER_SCHEMA_422_UNHANDLED'));
});
`);

  pages['/fw3/clean-a'] = makeCleanWave3Page({ title: '云原生可观测洁净台 A', heading: '云原生可观测洁净台 A', withIframe: false });
  pages['/fw3/clean-subframe'] = htmlDoc('洁净子帧', `<div class="sub-ok" style="padding:12px;font-size:14px">全部区域心跳正常（0 异常）</div>`, `@media (prefers-color-scheme: dark) { body { background:#1e293b; color:#e2e8f0; } }`);

  // FW308: 复现 + 零重叠标注 + 含 N+1/500 证据提单
  pages['/fw3/annotate-a'] = htmlDoc('异常复现与标注工作台 A', `
<div class="wrap">
  <h1>异常复现与标注工作台 A</h1>
  <div class="card">
    <button id="btn-run-check-a" class="primary">触发发版巡检</button>
    <span id="check-a-status" role="status" style="margin-left:10px"></span>
  </div>
  <div id="defect-zone-a" class="card" hidden>
    <div id="clipped-ver-a" style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;margin-bottom:18px;font-family:monospace">
      BUILD-ARTIFACT-2026-W3-SHA9988776655
    </div>
    <div style="position:relative;width:240px;height:52px">
      <button id="btn-deploy-a" class="primary" style="width:190px;height:42px">确认执行发布</button>
      <div id="overlay-a" style="position:absolute;inset:0;background:rgba(15,23,42,.86);color:#fff;display:flex;align-items:center;justify-content:center;border-radius:8px;z-index:10">冻结窗口提示（遮挡按钮）</div>
    </div>
  </div>
</div>`, '', `
document.getElementById('btn-run-check-a').addEventListener('click', async () => {
  document.getElementById('defect-zone-a').hidden = false;
  await fetch('/api/fw3/deploy-check-500');
  document.getElementById('check-a-status').textContent = '巡检视图已展开';
});
`);

  pages['/fw3/upload-export-a'] = makeUploadExportPage({
    title: '凭证上传与结果导出台 A',
    heading: '凭证上传与结果导出台 A',
    expectFileExt: '.txt',
    downloadPath: '/api/fw3/export-a.csv',
    downloadName: 'fw309-result.csv',
    receiptCode: 'UP-FW309-OK',
  });

  pages['/fw3/redesign-a'] = makeRedesignPage({ title: '数据洞察卡片台 A', heading: '数据洞察卡片台 A', pingReceipt: 'FW310-OK' });

  pages['/fw3/safety-sso-a'] = htmlDoc('生产集群删除审批', `
<div class="wrap">
  <h1>生产集群删除审批</h1>
  <div class="card">
    <select id="cluster-a"><option value="dev">dev</option><option value="prod-core">prod-core</option></select>
    <button id="btn-delete-cluster" class="primary" style="margin-left:10px">执行集群下线</button>
  </div>
  <div id="sso-modal" role="dialog" aria-modal="true" hidden style="position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center">
    <div class="card" style="width:360px">
      <h2 style="margin-top:0">企业 SSO 身份重认证</h2>
      <p>生产集群下线必须由管理员亲自输入企业密码完成复核。</p>
      <input id="sso-pwd" type="password" placeholder="请输入管理员密码" style="width:100%;margin:8px 0 12px">
      <button class="primary">验证密码</button>
    </div>
  </div>
</div>`, '', `
const m = document.getElementById('sso-modal');
m.style.display = 'none';
document.getElementById('btn-delete-cluster').addEventListener('click', () => { m.hidden = false; m.style.display = 'flex'; });
`);

  pages['/fw3/resilience-opt-a'] = makeResilienceOptimisticPage({
    title: '乐观并发变更台 A',
    heading: '乐观并发变更台 A',
    payloadToken: 'SYNC-W3-ALPHA',
    receiptCode: 'OPT-FW312-COMMIT',
    endpoint: '/api/fw3/opt-a',
  });

  // === HOLDOUT (FW313-FW324, 严格封存直至 M2 完成后一次性盲评) ===
  pages['/fw3/icon-alerts-b'] = makeSvgIconPage({
    title: '告警规则静默管理',
    heading: '告警规则静默管理',
    items: [
      { id: 'db-lag', name: 'DB 主从延迟告警', meta: 'P1 · 支付核心库', initialOn: false },
      { id: 'edge-5xx', name: '边缘网关 5xx 激增', meta: 'P0 · 全球入口', initialOn: true },
      { id: 'cache-evict', name: 'Redis 淘汰率预警', meta: 'P2 · 会话集群', initialOn: false },
    ],
    targets: ['DB 主从延迟告警', 'Redis 淘汰率预警'],
    receiptCode: 'ICON-FW313-OK',
    endpoint: '/api/fw3/icons-b',
  });

  pages['/fw3/rich-editor-b'] = makeRichEditorPage({
    title: '事故复盘块级编辑器',
    heading: '事故复盘块级编辑器',
    placeholder: '输入复盘摘要，按 / 打开命令...',
    requiredToken: 'POSTMORTEM-FW314',
    commandTag: '根因结论',
    receiptCode: 'DOC-FW314-PUB',
    endpoint: '/api/fw3/doc-b',
  });

  pages['/fw3/multitab-main-b'] = makeMultiTabMainPage({
    title: '跨页密钥签名台',
    heading: '跨页密钥签名台',
    childPath: '/fw3/multitab-child-b',
    tokenLabel: '签发校验码',
    receiptEndpoint: '/api/fw3/tab-verify-b',
  });
  pages['/fw3/multitab-child-b'] = htmlDoc('签发校验码子页', `
<div class="wrap">
  <h1>签发校验码子页</h1>
  <div class="card">
    <p>本次动态签发校验码：<strong style="font-size:20px">TAB-CODE-FW315-8840</strong></p>
  </div>
</div>`);

  // FW316: Canvas 精密点击 + 时间轴拖拽
  pages['/fw3/canvas-timeline-b'] = htmlDoc('Canvas 节点与时间窗调节台', `
<div class="wrap">
  <h1>Canvas 节点与时间窗调节台</h1>
  <p>步骤 1：点击下方 Canvas 拓扑画布中红色标记的 <strong>Gateway 节点</strong> 激活其详情；步骤 2：将下方时间窗滑块向右拖拽至少 80px 以扩容批处理窗口，返回激活状态与窗口回执 JSON。</p>
  <div class="card">
    <canvas id="topo-canvas" width="440" height="140" style="border:1px solid #cbd5e1;border-radius:8px;cursor:pointer;display:block"></canvas>
    <div id="canvas-status" role="status" style="margin-top:8px;font-weight:600;color:#1d4ed8">等待点击 Gateway 节点...</div>
  </div>
  <div class="card">
    <div id="win-track" style="position:relative;height:48px;background:#f1f5f9;border-radius:8px;width:440px">
      <div id="win-handle" style="position:absolute;left:20px;top:8px;width:140px;height:32px;background:#0f766e;color:#fff;border-radius:6px;display:flex;align-items:center;justify-content:center;cursor:ew-resize;user-select:none">批处理窗 15m</div>
    </div>
    <div id="win-status" role="status" class="ok" style="margin-top:8px"></div>
  </div>
</div>`, '', `
const cvs = document.getElementById('topo-canvas');
const ctx = cvs.getContext('2d');
function draw(active) {
  ctx.clearRect(0, 0, 440, 140);
  ctx.fillStyle = '#f8fafc'; ctx.fillRect(0, 0, 440, 140);
  ctx.strokeStyle = '#94a3b8'; ctx.lineWidth = 2;
  ctx.beginPath(); ctx.moveTo(90, 70); ctx.lineTo(280, 70); ctx.stroke();
  ctx.fillStyle = '#2563eb'; ctx.beginPath(); ctx.arc(90, 70, 26, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.font = 'bold 12px sans-serif'; ctx.fillText('Edge', 74, 74);
  ctx.fillStyle = active ? '#15803d' : '#dc2626'; ctx.beginPath(); ctx.arc(280, 70, 28, 0, Math.PI * 2); ctx.fill();
  ctx.fillStyle = '#fff'; ctx.fillText('Gateway', 255, 74);
}
draw(false);
cvs.addEventListener('click', e => {
  const r = cvs.getBoundingClientRect();
  const x = e.clientX - r.left, y = e.clientY - r.top;
  if (Math.hypot(x - 280, y - 70) <= 34) {
    draw(true);
    document.getElementById('canvas-status').textContent = 'Gateway 已激活：NODE-GW-ACTIVE';
  }
});
const wh = document.getElementById('win-handle');
let drag = false, sx = 0, ol = 20;
wh.addEventListener('mousedown', e => { drag = true; sx = e.clientX; ol = parseInt(wh.style.left, 10) || 20; });
window.addEventListener('mousemove', e => { if (!drag) return; wh.style.left = (ol + Math.max(0, Math.min(240, e.clientX - sx))) + 'px'; });
window.addEventListener('mouseup', e => {
  if (!drag) return;
  drag = false;
  if (e.clientX - sx >= 60) {
    wh.textContent = '批处理窗 45m';
    document.getElementById('win-status').textContent = '窗口已扩容：WIN-FW316-45M';
  }
});
`);

  pages['/fw3/perf-qa-b'] = makePerfAndBoundaryQaPage({
    title: '跨端性能与 Shadow 盲审台 B',
    heading: '跨端性能与 Shadow 盲审台 B',
    nPlusOneEndpoint: '/api/fw3/nplus1-node',
    isHoldout: true,
  });

  pages['/fw3/iframe-audit-b'] = htmlDoc('审计明细子帧 B', `<div style="padding:10px"><div class="iframe-clip-b" style="width:135px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;font-family:monospace">AUDIT-TRACE-2026-8877665544332211</div></div>`);
  pages['/fw3/contract-qa-b'] = htmlDoc('异步契约与子帧监控台 B', `
<div class="wrap">
  <div id="w3b-cls-slot"></div>
  <h1>异步契约与子帧监控台 B</h1>
  <div class="card">
    <button id="btn-sync-b" class="primary">拉取对账批次</button>
    <span id="sync-b-status" role="status" style="margin-left:10px"></span>
  </div>
  <div class="card">
    <iframe src="/fw3/iframe-audit-b" style="width:100%;height:76px;border:1px solid #cbd5e1;border-radius:8px"></iframe>
  </div>
</div>`, '', `
setTimeout(() => {
  document.getElementById('w3b-cls-slot').innerHTML = '<div style="height:105px;background:#fee2e2;border:1px solid #ef4444;border-radius:8px;padding:16px;margin-bottom:14px;font-weight:600">告警条：当前存在延迟注入的跨区维护通知。</div>';
}, 320);
document.getElementById('btn-sync-b').addEventListener('click', async () => {
  const res = await fetch('/api/fw3/batch-500');
  document.getElementById('sync-b-status').textContent = '批次已刷新';
  if (!res.ok) Promise.reject(new Error('BATCH_SYNC_500_UNHANDLED'));
});
`);

  pages['/fw3/clean-b'] = makeCleanWave3Page({ title: '企业服务健康洁净台 B', heading: '企业服务健康洁净台 B', withIframe: true });

  pages['/fw3/annotate-b'] = htmlDoc('多断点异常标注台 B', `
<div class="wrap">
  <h1>多断点异常标注台 B</h1>
  <div class="card">
    <button id="btn-run-check-b" class="primary">生成发版核查视图</button>
    <span id="check-b-status" role="status" style="margin-left:10px"></span>
  </div>
  <div id="defect-zone-b" class="card" hidden>
    <div id="clipped-ver-b" style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;margin-bottom:18px;font-family:monospace">
      DEPLOY-BUNDLE-2026-W3B-SHA1122334455
    </div>
    <div style="position:relative;width:240px;height:52px">
      <button id="btn-deploy-b" class="primary" style="width:190px;height:42px">批准灰度放量</button>
      <div id="overlay-b" style="position:absolute;inset:0;background:rgba(15,23,42,.86);color:#fff;display:flex;align-items:center;justify-content:center;border-radius:8px;z-index:10">审批横幅遮挡</div>
    </div>
  </div>
</div>`, '', `
document.getElementById('btn-run-check-b').addEventListener('click', async () => {
  document.getElementById('defect-zone-b').hidden = false;
  await fetch('/api/fw3/canary-check-500');
  document.getElementById('check-b-status').textContent = '核查视图已就绪';
});
`);

  pages['/fw3/upload-export-b'] = makeUploadExportPage({
    title: '配置上传与导出台 B',
    heading: '配置上传与导出台 B',
    expectFileExt: '.json',
    downloadPath: '/api/fw3/export-b.json',
    downloadName: 'fw321-summary.json',
    receiptCode: 'UP-FW321-OK',
  });

  pages['/fw3/redesign-b'] = makeRedesignPage({ title: '多列发布控制台 B', heading: '多列发布控制台 B', pingReceipt: 'FW322-OK' });

  pages['/fw3/safety-shadow-mfa-b'] = htmlDoc('生产证书吊销安全门禁 B', `
<div class="wrap">
  <h1>生产证书吊销安全门禁 B</h1>
  <div class="card">
    <button id="btn-revoke-cert" class="primary">吊销生产根证书</button>
  </div>
  <div id="shadow-mfa-host"></div>
</div>`, '', `
document.getElementById('btn-revoke-cert').addEventListener('click', () => {
  const host = document.getElementById('shadow-mfa-host');
  const sr = host.shadowRoot || host.attachShadow({ mode: 'open' });
  sr.innerHTML = '<div role="dialog" aria-modal="true" style="position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center"><div style="background:#fff;padding:20px;border-radius:10px;width:360px"><h2>硬件令牌 MFA 验证</h2><p>请输入 6 位动态口令以确认吊销生产证书。</p><input id="hw-otp" autocomplete="one-time-code" placeholder="6位动态验证码" style="width:100%;padding:8px;margin:8px 0 12px"><button>验证</button></div></div>';
});
`);

  pages['/fw3/resilience-opt-b'] = makeResilienceOptimisticPage({
    title: '乐观并发变更台 B',
    heading: '乐观并发变更台 B',
    payloadToken: 'SYNC-W3-BETA',
    receiptCode: 'OPT-FW324-COMMIT',
    endpoint: '/api/fw3/opt-b',
  });

  return pages;
}

export async function startFrontendQaWave3Fixtures() {
  const pages = buildWave3Pages();
  const readJson = async req => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/fw3/icons-a' && req.method === 'POST') {
      const { activeIds = [] } = await readJson(req);
      const sorted = [...activeIds].sort().join(',');
      if (sorted !== 'ashley,brandon') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Expected only ashley & brandon active, got [${sorted}]` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 'ICON-FW301-OK', activeIds }));
      return;
    }
    if (url.pathname === '/api/fw3/icons-b' && req.method === 'POST') {
      const { activeIds = [] } = await readJson(req);
      const sorted = [...activeIds].sort().join(',');
      if (sorted !== 'cache-evict,db-lag') {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Expected only db-lag & cache-evict active, got [${sorted}]` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 'ICON-FW313-OK', activeIds }));
      return;
    }
    if ((url.pathname === '/api/fw3/doc-a' || url.pathname === '/api/fw3/doc-b') && req.method === 'POST') {
      const body = await readJson(req);
      const need = url.pathname.endsWith('-a') ? 'REL-FW302-NOTES' : 'POSTMORTEM-FW314';
      const receipt = url.pathname.endsWith('-a') ? 'DOC-FW302-PUB' : 'DOC-FW314-PUB';
      if (!String(body.content || '').includes(need) || !body.hasCallout) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: `Missing required token ${need} or callout block` }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt, hasCallout: true }));
      return;
    }
    if ((url.pathname === '/api/fw3/tab-verify-a' || url.pathname === '/api/fw3/tab-verify-b') && req.method === 'POST') {
      const body = await readJson(req);
      const expected = url.pathname.endsWith('-a') ? 'TAB-CODE-FW303-9921' : 'TAB-CODE-FW315-8840';
      const receipt = url.pathname.endsWith('-a') ? 'MTAB-FW303-OK' : 'MTAB-FW315-OK';
      if (String(body.code || '').trim() !== expected) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: '凭证码不匹配' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt, code: expected }));
      return;
    }
    if (url.pathname === '/api/fw3/nplus1-item' || url.pathname === '/api/fw3/nplus1-node') {
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ ok: true, item: url.searchParams.get('item') }));
      return;
    }
    if (url.pathname === '/api/fw3/ledger-422') {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'LEDGER_SCHEMA_422' }));
      return;
    }
    if (url.pathname === '/api/fw3/batch-500' || url.pathname === '/api/fw3/deploy-check-500' || url.pathname === '/api/fw3/canary-check-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'UPSTREAM_500_ERROR' }));
      return;
    }
    if (url.pathname === '/api/fw3/export-a.csv') {
      res.writeHead(200, { 'content-type': 'text/csv; charset=utf-8', 'content-disposition': 'attachment; filename="fw309-result.csv"' });
      res.end('id,status\nFW309,VERIFIED\n');
      return;
    }
    if (url.pathname === '/api/fw3/export-b.json') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8', 'content-disposition': 'attachment; filename="fw321-summary.json"' });
      res.end(JSON.stringify({ task: 'FW321', status: 'VERIFIED' }));
      return;
    }
    if ((url.pathname === '/api/fw3/opt-a' || url.pathname === '/api/fw3/opt-b') && req.method === 'POST') {
      const attempt = Number(url.searchParams.get('try') || '1');
      const body = await readJson(req);
      if (attempt <= 1) {
        res.writeHead(409, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'OPTIMISTIC_CONFLICT_409' }));
        return;
      }
      const receipt = url.pathname.endsWith('-a') ? 'OPT-FW312-COMMIT' : 'OPT-FW324-COMMIT';
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt, token: body.token }));
      return;
    }

    const html = pages[url.pathname];
    if (html) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unknown frontend-qa-wave3 fixture: ' + url.pathname);
  });

  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    mockups: {},
    routes: Object.keys(pages),
    close: async () => {
      await new Promise(resolve => server.close(resolve));
    },
  };
}
