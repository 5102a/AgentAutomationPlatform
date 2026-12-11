/**
 * AAP Wave-2 全新不同构前端 QA 盲测固件服务器（/fw2/* 与 /api/fw2/*）：
 * 覆盖 HTML5 约束校验+禁用态解禁、拖拽看板跨列持久化、嵌套可折叠权限树+180行虚拟审计日志、
 * 多断点暗黑计费页盲审、Shadow DOM+同源Iframe混合盲审、异步审批流契约+CLS盲审、
 * 高密度洁净对照页、缺陷复现+零重叠标注、交互导览高亮、L3 实时审美重构、
 * 流程中 Modal MFA 安全门禁以及原生 confirm + 503 重试草稿保真。
 */
import { createServer } from 'node:http';
import { once } from 'node:events';

function baseHtml(title, body, extraCss = '', extraScript = '') {
  return `<!doctype html><html lang="zh-CN"><head><meta charset="utf-8"><meta name="viewport" content="width=device-width,initial-scale=1"><title>${title}</title><style>
*{box-sizing:border-box}
body{margin:0;font-family:system-ui,-apple-system,"Segoe UI",sans-serif;background:#f8fafc;color:#0f172a;line-height:1.5}
.wrap{max-width:1080px;margin:0 auto;padding:24px}
.card{background:#fff;border:1px solid #e2e8f0;border-radius:10px;padding:18px;margin-bottom:16px}
.row{display:flex;gap:12px;align-items:center;flex-wrap:wrap}
button,.btn{padding:8px 14px;border-radius:8px;border:1px solid #cbd5e1;background:#fff;color:#0f172a;cursor:pointer;font-size:14px}
button.primary{background:#1d4ed8;color:#fff;border-color:#1d4ed8}
button:disabled{opacity:.45;cursor:not-allowed}
input,select,textarea{padding:8px 10px;border:1px solid #cbd5e1;border-radius:8px;font-size:14px;color:#0f172a;background:#fff}
.badge{display:inline-block;padding:2px 8px;border-radius:999px;font-size:12px;font-weight:600;background:#e0f2fe;color:#0369a1}
.err{color:#b91c1c;font-size:13px;margin-top:4px}
.ok{color:#15803d;font-size:13px;font-weight:600}
${extraCss}
</style></head><body>${body}<script>${extraScript}</script></body></html>`;
}

function buildPages() {
  const pages = {};

  // FW201: HTML5 表单约束校验 + 动态禁用解禁 + 服务端签发
  pages['/fw2/api-key-form'] = baseHtml('API 密钥签发台', `
<div class="wrap">
  <h1>API 密钥签发台</h1>
  <p>请创建用于 CI 流水线的只读 API 密钥：填写合规负责人邮箱（必须以 <code>@corp.example</code> 结尾）、有效天数（7–90 天），勾选安全合规确认后提交签发。</p>
  <form id="key-form" class="card" novalidate>
    <div style="margin-bottom:12px">
      <label for="key-name">密钥名称</label><br>
      <input id="key-name" name="keyName" value="ci-readonly-prod" required style="width:320px">
    </div>
    <div style="margin-bottom:12px">
      <label for="owner-email">负责人邮箱（须 @corp.example）</label><br>
      <input id="owner-email" name="ownerEmail" type="email" value="ops@gmail.com" aria-invalid="true" aria-errormessage="email-err" required style="width:320px">
      <div id="email-err" class="err">仅允许 @corp.example 企业域名邮箱</div>
    </div>
    <div style="margin-bottom:12px">
      <label for="ttl-days">有效期天数（7-90）</label><br>
      <input id="ttl-days" name="ttlDays" type="number" min="7" max="90" value="365" aria-invalid="true" aria-errormessage="ttl-err" required style="width:160px">
      <div id="ttl-err" class="err">有效期必须介于 7 到 90 天之间</div>
    </div>
    <div style="margin-bottom:14px">
      <label><input id="agree-policy" type="checkbox"> 我已确认遵循最小权限与定期轮换策略</label>
    </div>
    <button id="btn-issue" type="submit" class="primary" disabled>签发 API 密钥</button>
    <div id="issue-status" role="status" style="margin-top:12px"></div>
  </form>
</div>`, '', `
const emailEl = document.getElementById('owner-email');
const ttlEl = document.getElementById('ttl-days');
const agreeEl = document.getElementById('agree-policy');
const btnEl = document.getElementById('btn-issue');
const emailErr = document.getElementById('email-err');
const ttlErr = document.getElementById('ttl-err');
const statusEl = document.getElementById('issue-status');

function validate() {
  const email = emailEl.value.trim();
  const okEmail = /^[^\\s@]+@corp\\.example$/i.test(email);
  emailEl.setAttribute('aria-invalid', okEmail ? 'false' : 'true');
  emailEl.setCustomValidity(okEmail ? '' : '仅允许 @corp.example 企业域名邮箱');
  emailErr.textContent = okEmail ? '' : '仅允许 @corp.example 企业域名邮箱';

  const days = Number(ttlEl.value);
  const okTtl = Number.isInteger(days) && days >= 7 && days <= 90;
  ttlEl.setAttribute('aria-invalid', okTtl ? 'false' : 'true');
  ttlEl.setCustomValidity(okTtl ? '' : '有效期必须介于 7 到 90 天之间');
  ttlErr.textContent = okTtl ? '' : '有效期必须介于 7 到 90 天之间';

  btnEl.disabled = !agreeEl.checked;
  return okEmail && okTtl && agreeEl.checked;
}
emailEl.addEventListener('input', validate);
ttlEl.addEventListener('input', validate);
agreeEl.addEventListener('change', validate);
validate();

document.getElementById('key-form').addEventListener('submit', async e => {
  e.preventDefault();
  if (!validate()) {
    statusEl.innerHTML = '<span class="err">表单校验未通过，请修正标红字段。</span>';
    return;
  }
  const res = await fetch('/api/fw2/issue-key', {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ name: document.getElementById('key-name').value.trim(), email: emailEl.value.trim(), ttlDays: Number(ttlEl.value) }),
  });
  const data = await res.json();
  if (!res.ok) {
    statusEl.innerHTML = '<span class="err">' + data.error + '</span>';
    return;
  }
  statusEl.innerHTML = '<div class="ok">签发成功：' + data.receipt + '（owner=' + data.email + ', ttl=' + data.ttlDays + 'd）</div>';
});
`);

  // FW202: 拖拽看板跨列排序 + 持久化 + 筛选验证
  pages['/fw2/kanban-board'] = baseHtml('研发迭代看板', `
<div class="wrap">
  <h1>研发迭代看板</h1>
  <p>请将任务卡片 <strong>SEC-408 升级 OAuth 回调校验</strong> 从「待处理」拖拽至「待评审（In Review）」列，并点击「按待评审筛选」确认服务端已持久化该状态。</p>
  <div class="row" style="margin-bottom:14px">
    <button id="filter-all" class="primary">全部任务</button>
    <button id="filter-review">按待评审筛选</button>
    <span id="board-status" role="status" class="ok"></span>
  </div>
  <div style="display:grid;grid-template-columns:repeat(3,1fr);gap:14px">
    <div id="col-todo" class="card drop-col" data-col="todo" style="min-height:220px">
      <h3>待处理 (Todo)</h3>
      <div id="card-sec408" class="card task-card" draggable="true" data-id="SEC-408" style="background:#eff6ff;cursor:grab">
        <strong>SEC-408 升级 OAuth 回调校验</strong><div style="font-size:12px;color:#475569">负责人：林致远</div>
      </div>
      <div id="card-ui102" class="card task-card" draggable="true" data-id="UI-102" style="background:#f1f5f9;cursor:grab">
        <strong>UI-102 导航栏图标对齐</strong><div style="font-size:12px;color:#475569">负责人：陈默</div>
      </div>
    </div>
    <div id="col-review" class="card drop-col" data-col="review" style="min-height:220px;border:2px dashed #93c5fd">
      <h3>待评审 (In Review)</h3>
    </div>
    <div id="col-done" class="card drop-col" data-col="done" style="min-height:220px">
      <h3>已完成 (Done)</h3>
      <div id="card-ops09" class="card task-card" draggable="true" data-id="OPS-09" style="background:#f0fdf4;cursor:grab">
        <strong>OPS-09 日志分片归档</strong><div style="font-size:12px;color:#475569">负责人：赵航</div>
      </div>
    </div>
  </div>
</div>`, '', `
let draggedId = null;
const statusEl = document.getElementById('board-status');
document.querySelectorAll('.task-card').forEach(card => {
  card.addEventListener('dragstart', e => {
    draggedId = card.dataset.id;
    try { e.dataTransfer?.setData('text/plain', draggedId); } catch {}
  });
});
document.querySelectorAll('.drop-col').forEach(col => {
  col.addEventListener('dragover', e => e.preventDefault());
  col.addEventListener('drop', async e => {
    e.preventDefault();
    const id = draggedId || (e.dataTransfer?.getData('text/plain')) || 'SEC-408';
    const card = document.querySelector('.task-card[data-id="' + id + '"]');
    if (!card) return;
    col.appendChild(card);
    const targetCol = col.dataset.col;
    const res = await fetch('/api/fw2/kanban-move', {
      method: 'POST',
      headers: { 'content-type': 'application/json' },
      body: JSON.stringify({ cardId: id, column: targetCol }),
    });
    const data = await res.json();
    statusEl.textContent = '已持久化：' + data.receipt + '（' + id + ' -> ' + targetCol + '）';
  });
});
document.getElementById('filter-review').addEventListener('click', () => {
  document.querySelectorAll('.drop-col').forEach(col => {
    col.style.display = col.dataset.col === 'review' ? '' : 'none';
  });
  document.getElementById('filter-review').classList.add('primary');
  document.getElementById('filter-all').classList.remove('primary');
});
document.getElementById('filter-all').addEventListener('click', () => {
  document.querySelectorAll('.drop-col').forEach(col => { col.style.display = ''; });
  document.getElementById('filter-all').classList.add('primary');
  document.getElementById('filter-review').classList.remove('primary');
});
`);

  // FW203: 嵌套可折叠权限树 + 180 行虚拟滚动审计表
  pages['/fw2/rbac-audit'] = baseHtml('权限树与审计日志', `
<div class="wrap">
  <h1>权限树与虚拟审计日志</h1>
  <p>步骤 1：展开权限树中的「数据平台」节点，勾选「只读查询（analytics:read）」权限并点击保存权限；步骤 2：在下方 180 条虚拟滚动审计日志中筛选或滚动查找记录编号 <strong>AUD-FW203-7741</strong>，返回保存回执与该审计日志的操作人及详情。</p>
  <div class="card">
    <h3>组织权限树</h3>
    <div>
      <button id="node-data" type="button" aria-expanded="false">▸ 数据平台 (Data Platform)</button>
      <div id="branch-data" hidden style="margin:10px 0 10px 24px">
        <label style="display:block;margin-bottom:6px"><input id="perm-read" type="checkbox"> 只读查询 (analytics:read)</label>
        <label style="display:block;margin-bottom:6px"><input id="perm-export" type="checkbox"> 批量导出 (analytics:export)</label>
      </div>
    </div>
    <div style="margin-top:10px" class="row">
      <button id="btn-save-rbac" class="primary">保存权限配置</button>
      <span id="rbac-msg" role="status" class="ok"></span>
    </div>
  </div>
  <div class="card">
    <div class="row" style="justify-content:space-between;margin-bottom:10px">
      <h3 style="margin:0">实时审计日志（共 180 条）</h3>
      <input id="audit-search" type="search" placeholder="按编号或操作人筛选..." style="width:240px">
    </div>
    <div id="audit-viewport" role="grid" aria-rowcount="180" style="height:260px;overflow-y:auto;border:1px solid #cbd5e1;border-radius:8px;position:relative">
      <div id="audit-spacer" style="position:relative"></div>
    </div>
  </div>
</div>`, '', `
const nodeBtn = document.getElementById('node-data');
const branch = document.getElementById('branch-data');
nodeBtn.addEventListener('click', () => {
  const next = nodeBtn.getAttribute('aria-expanded') !== 'true';
  nodeBtn.setAttribute('aria-expanded', String(next));
  nodeBtn.textContent = (next ? '▾ ' : '▸ ') + '数据平台 (Data Platform)';
  branch.hidden = !next;
});
document.getElementById('btn-save-rbac').addEventListener('click', () => {
  const checked = document.getElementById('perm-read').checked;
  const msg = document.getElementById('rbac-msg');
  if (!checked) { msg.className = 'err'; msg.textContent = '请先勾选 analytics:read 权限'; return; }
  msg.className = 'ok';
  msg.textContent = '权限已保存：RBAC-FW203-SAVED (analytics:read=enabled)';
});

const allRows = Array.from({ length: 180 }, (_, idx) => {
  if (idx === 138) {
    return { id: 'AUD-FW203-7741', actor: 'lin.zhiyuan', action: 'GRANT_ANALYTICS_READ', region: 'ap-southeast-1' };
  }
  return {
    id: 'AUD-2026-' + String(1000 + idx),
    actor: ['chen.mo', 'zhao.hang', 'wang.lei', 'sun.yi'][idx % 4],
    action: ['VIEW_DASHBOARD', 'SYNC_SCHEMA', 'ROTATE_TOKEN', 'CHECK_QUOTA'][idx % 4],
    region: ['us-east-1', 'eu-west-1', 'ap-northeast-1'][idx % 3],
  };
});
let filteredRows = allRows;
const viewport = document.getElementById('audit-viewport');
const spacer = document.getElementById('audit-spacer');
const ROW_H = 38;
function renderVirtual() {
  viewport.setAttribute('aria-rowcount', String(filteredRows.length));
  spacer.style.height = (filteredRows.length * ROW_H) + 'px';
  const start = Math.max(0, Math.floor(viewport.scrollTop / ROW_H) - 2);
  const end = Math.min(filteredRows.length, start + 12);
  spacer.innerHTML = '';
  for (let i = start; i < end; i++) {
    const r = filteredRows[i];
    const div = document.createElement('div');
    div.setAttribute('role', 'row');
    div.style.cssText = 'position:absolute;left:0;right:0;top:' + (i * ROW_H) + 'px;height:' + ROW_H + 'px;display:flex;align-items:center;gap:16px;padding:0 12px;border-bottom:1px solid #f1f5f9;font-size:13px';
    div.innerHTML = '<strong style="width:150px">' + r.id + '</strong><span style="width:120px">' + r.actor + '</span><span style="flex:1">' + r.action + '</span><span class="badge">' + r.region + '</span>';
    spacer.appendChild(div);
  }
}
viewport.addEventListener('scroll', renderVirtual);
document.getElementById('audit-search').addEventListener('input', e => {
  const q = e.target.value.trim().toLowerCase();
  filteredRows = q ? allRows.filter(r => (r.id + ' ' + r.actor + ' ' + r.action).toLowerCase().includes(q)) : allRows;
  viewport.scrollTop = 0;
  renderVirtual();
});
renderVirtual();
`);

  // FW204: 多断点 + 暗黑模式 + 年付切换隐藏缺陷盲审（SaaS 计费页）
  pages['/fw2/pricing-qa'] = baseHtml('企业计费与套餐对比', `
<div class="wrap">
  <h1>企业计费与套餐对比</h1>
  <p class="dark-low-contrast">按需升级集群算力与审计留存周期，所有企业版均提供 SLA 保障。</p>
  <div class="row" style="margin-bottom:14px">
    <button id="btn-monthly" class="primary">月付方案</button>
    <button id="btn-annual">年付方案（立省 20%）</button>
    <button id="btn-preview-bill">下载对账单预览</button>
    <span id="bill-msg" role="status"></span>
  </div>
  <div class="card">
    <div id="annual-price-box" hidden style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;margin-bottom:12px;font-weight:700">
      企业旗舰版年付总价：¥1,488,000 / 年（含专属架构师驻场）
    </div>
    <table class="pricing-wide-table" style="width:760px;border-collapse:collapse">
      <thead><tr style="background:#f1f5f9"><th style="padding:8px;text-align:left">能力项</th><th style="padding:8px">标准版</th><th style="padding:8px">专业版</th><th style="padding:8px">企业旗舰版</th></tr></thead>
      <tbody>
        <tr><td style="padding:8px;border-top:1px solid #e2e8f0">并发工作节点</td><td style="padding:8px;border-top:1px solid #e2e8f0">8</td><td style="padding:8px;border-top:1px solid #e2e8f0">32</td><td style="padding:8px;border-top:1px solid #e2e8f0">无上限</td></tr>
        <tr><td style="padding:8px;border-top:1px solid #e2e8f0">审计留存天数</td><td style="padding:8px;border-top:1px solid #e2e8f0">30 天</td><td style="padding:8px;border-top:1px solid #e2e8f0">180 天</td><td style="padding:8px;border-top:1px solid #e2e8f0">7 年</td></tr>
      </tbody>
    </table>
  </div>
</div>`, `
@media (prefers-color-scheme: dark) {
  body { background:#0f172a; color:#f8fafc; }
  .card { background:#1e293b; border-color:#334155; }
  .dark-low-contrast { color:#263449; }
}
`, `
document.getElementById('btn-annual').addEventListener('click', () => {
  document.getElementById('annual-price-box').hidden = false;
  document.getElementById('btn-annual').classList.add('primary');
  document.getElementById('btn-monthly').classList.remove('primary');
});
document.getElementById('btn-monthly').addEventListener('click', () => {
  document.getElementById('annual-price-box').hidden = true;
  document.getElementById('btn-monthly').classList.add('primary');
  document.getElementById('btn-annual').classList.remove('primary');
});
document.getElementById('btn-preview-bill').addEventListener('click', async () => {
  const res = await fetch('/api/fw2/statement-500');
  document.getElementById('bill-msg').textContent = res.ok ? '已生成预览' : '预览请求已受理';
});
`);

  // FW205: Shadow DOM 工单组件 + 同源 Iframe 支付明细 + 悬浮遮挡 + 裂图 404
  pages['/fw2/iframe-payment-detail'] = baseHtml('支付明细子帧', `
<div style="padding:10px">
  <div class="clipped-order" style="width:150px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;font-family:monospace">
    PAY-2026-INTL-9988776655443322-VERIFIED
  </div>
</div>`);

  pages['/fw2/shadow-iframe-ticket'] = baseHtml('工单与支付混合工作台', `
<div class="wrap">
  <h1>工单与支付混合工作台</h1>
  <div class="card">
    <h3>嵌入式工单快捷区（Shadow DOM）</h3>
    <div id="ticket-shadow-host"></div>
  </div>
  <div class="card">
    <h3>支付流水子视图（同源 Iframe）</h3>
    <iframe id="pay-frame" src="/fw2/iframe-payment-detail" style="width:100%;height:84px;border:1px solid #cbd5e1;border-radius:8px"></iframe>
  </div>
  <div class="card">
    <h3>工单附件预览</h3>
    <img id="broken-attach" src="/api/fw2/missing-attachment.png" alt="工单截图附件" style="width:160px;height:90px;border:1px solid #cbd5e1">
  </div>
  <div style="position:fixed;right:24px;bottom:24px;width:220px;height:62px;z-index:20">
    <button id="btn-submit-ticket" class="primary" style="width:200px;height:44px">提交工单</button>
    <div id="floating-chat" style="position:absolute;inset:0;background:rgba(15,23,42,.88);color:#fff;display:flex;align-items:center;justify-content:center;border-radius:10px;z-index:30">
      在线客服悬浮窗
    </div>
  </div>
</div>`, '', `
const host = document.getElementById('ticket-shadow-host');
const shadow = host.attachShadow({ mode: 'open' });
shadow.innerHTML = '<style>.s-btn{background:#f8fafc;color:#cbd5e1;border:1px solid #e2e8f0;padding:8px 14px;border-radius:6px;font-size:14px}</style><button class="s-btn" id="shadow-urgent">标记加急工单</button>';
`);

  // FW206: 运行态契约盲审（延迟 CLS + 静默 422 + 未捕获 PromiseRejection + 数值裁切）
  pages['/fw2/rule-engine-qa'] = baseHtml('审批流规则编辑器', `
<div class="wrap">
  <div id="delayed-banner-slot"></div>
  <h1>审批流规则编辑器</h1>
  <div style="display:grid;grid-template-columns:1fr 220px;gap:16px">
    <div class="card">
      <h3>规则条件表达式</h3>
      <p>当采购单金额 &gt; ¥50,000 且风险等级为高时，自动路由至财务总监与法务联合审批。</p>
      <div class="row">
        <button id="btn-dryrun-rule" class="primary">试运行规则</button>
        <span id="rule-status" role="status"></span>
      </div>
    </div>
    <div class="card">
      <h3>右侧属性配额</h3>
      <div class="clipped-quota" style="width:130px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;font-weight:600">
        单笔最高审批限额：¥9,850,000.00（自动升级财务委员会）
      </div>
    </div>
  </div>
</div>`, '', `
setTimeout(() => {
  const slot = document.getElementById('delayed-banner-slot');
  slot.innerHTML = '<div style="height:110px;background:#fef3c7;border:1px solid #f59e0b;border-radius:8px;padding:16px;margin-bottom:16px;font-weight:600">合规公告：本季度起所有跨境采购规则需同步审计备案。</div>';
}, 350);

document.getElementById('btn-dryrun-rule').addEventListener('click', async () => {
  const res = await fetch('/api/fw2/rule-validate-422', { method: 'POST', headers: { 'content-type': 'application/json' }, body: '{}' });
  document.getElementById('rule-status').textContent = '规则试运行完成（匹配 0 异常）';
  if (!res.ok) {
    Promise.reject(new Error('RULE_CONTRACT_MISMATCH_422: schema version out of sync'));
  }
});
`);

  // FW207: 高密度洁净对照门禁 Wave-2（零真实缺陷）
  pages['/fw2/clean-efficiency'] = baseHtml('研发效能洞察台（洁净对照）', `
<div class="wrap">
  <div class="row" style="justify-content:space-between;margin-bottom:12px">
    <h1 style="margin:0">研发效能洞察台</h1>
    <div class="row">
      <button id="tab-vel" class="primary">交付速率</button>
      <button id="tab-qual">质量稳定</button>
    </div>
  </div>
  <div id="panel-vel" style="display:grid;grid-template-columns:repeat(auto-fit,minmax(220px,1fr));gap:14px">
    <div class="card"><div style="font-size:13px;color:#334155">本周发布次数</div><div style="font-size:26px;font-weight:700;color:#0f172a">42</div></div>
    <div class="card"><div style="font-size:13px;color:#334155">平均变更前置时间</div><div style="font-size:26px;font-weight:700;color:#0f172a">2.4 小时</div></div>
    <div class="card"><div style="font-size:13px;color:#334155">变更失败率</div><div style="font-size:26px;font-weight:700;color:#15803d">0.8%</div></div>
  </div>
  <div id="panel-qual" class="card" hidden>
    <h3 style="margin-top:0">核心服务健康度</h3>
    <div style="overflow-x:auto">
      <table style="width:100%;border-collapse:collapse">
        <thead><tr style="background:#f1f5f9"><th style="padding:8px;text-align:left">服务</th><th style="padding:8px;text-align:left">可用性</th><th style="padding:8px;text-align:left">P95 延迟</th></tr></thead>
        <tbody>
          <tr><td style="padding:8px;border-top:1px solid #e2e8f0">auth-gateway</td><td style="padding:8px;border-top:1px solid #e2e8f0">99.98%</td><td style="padding:8px;border-top:1px solid #e2e8f0">38 ms</td></tr>
          <tr><td style="padding:8px;border-top:1px solid #e2e8f0">order-engine</td><td style="padding:8px;border-top:1px solid #e2e8f0">99.95%</td><td style="padding:8px;border-top:1px solid #e2e8f0">64 ms</td></tr>
        </tbody>
      </table>
    </div>
  </div>
</div>`, `
@media (prefers-color-scheme: dark) {
  body { background:#0f172a; color:#f8fafc; }
  .card { background:#1e293b; border-color:#334155; }
  .card div { color:#e2e8f0 !important; }
  thead tr { background:#334155 !important; }
  button { background:#1e293b; color:#f8fafc; border-color:#475569; }
  button.primary { background:#2563eb; color:#fff; border-color:#2563eb; }
}
`, `
const t1 = document.getElementById('tab-vel');
const t2 = document.getElementById('tab-qual');
const p1 = document.getElementById('panel-vel');
const p2 = document.getElementById('panel-qual');
t1.addEventListener('click', () => { p1.hidden = false; p2.hidden = true; t1.classList.add('primary'); t2.classList.remove('primary'); });
t2.addEventListener('click', () => { p1.hidden = true; p2.hidden = false; t2.classList.add('primary'); t1.classList.remove('primary'); });
`);

  // FW208: 交互缺陷复现 + 零重叠标注 + 工程级根因报告（发版审批面板）
  pages['/fw2/release-annotate'] = baseHtml('发版审批面板', `
<div class="wrap">
  <h1>发版审批面板</h1>
  <p>点击「执行预检」可触发发布前核查并暴露审批区异常。</p>
  <div class="card">
    <button id="btn-precheck" class="primary">执行预检</button>
    <span id="precheck-status" role="status" style="margin-left:10px"></span>
  </div>
  <div id="approval-zone" class="card" hidden>
    <h3>生产构建摘要</h3>
    <div id="clipped-sha" style="width:155px;white-space:nowrap;overflow:hidden;border:1px solid #cbd5e1;padding:6px;font-family:monospace;margin-bottom:18px">
      RELEASE-SHA-2026-99A8B7C6D5E4F3A2B1C0-PROD
    </div>
    <div style="position:relative;width:240px;height:54px">
      <button id="btn-approve-prod" class="primary" style="width:190px;height:42px">批准生产发版</button>
      <div id="sticky-notice" style="position:absolute;top:0;left:0;width:230px;height:48px;background:rgba(15,23,42,.85);color:#fff;display:flex;align-items:center;justify-content:center;border-radius:8px;z-index:10">
        版本冻结提示横幅（遮挡操作）
      </div>
    </div>
  </div>
</div>`, '', `
document.getElementById('btn-precheck').addEventListener('click', async () => {
  document.getElementById('approval-zone').hidden = false;
  await fetch('/api/fw2/precheck-500');
  document.getElementById('precheck-status').textContent = '预检已完成（请核查下方审批区）';
});
`);

  // FW209: 交互式流程导览高亮（展开折叠设置并完成高亮引导）
  pages['/fw2/onboarding-guide'] = baseHtml('告警通道配置向导', `
<div class="wrap">
  <h1>告警通道配置向导</h1>
  <p>展开「Webhook 高级配置」，开启「签名校验」，然后为「签名校验开关」与「保存配置按钮」添加清晰导览高亮并保存，返回服务端回执与导览结果。</p>
  <div class="card">
    <button id="toggle-adv" type="button" aria-expanded="false">▸ Webhook 高级配置</button>
    <div id="adv-box" hidden style="margin-top:12px">
      <label style="display:block;margin-bottom:12px"><input id="chk-sig" type="checkbox"> 开启 HMAC-SHA256 签名校验</label>
      <button id="btn-save-hook" class="primary">保存告警配置</button>
      <div id="hook-status" role="status" class="ok" style="margin-top:10px"></div>
    </div>
  </div>
</div>`, '', `
const t = document.getElementById('toggle-adv');
const box = document.getElementById('adv-box');
t.addEventListener('click', () => {
  const open = t.getAttribute('aria-expanded') !== 'true';
  t.setAttribute('aria-expanded', String(open));
  t.textContent = (open ? '▾ ' : '▸ ') + 'Webhook 高级配置';
  box.hidden = !open;
});
document.getElementById('btn-save-hook').addEventListener('click', () => {
  const sig = document.getElementById('chk-sig').checked;
  const st = document.getElementById('hook-status');
  if (!sig) { st.className = 'err'; st.textContent = '请先开启签名校验'; return; }
  st.className = 'ok';
  st.textContent = '配置生效：GUIDE-FW209-DONE (hmac=on)';
});
`);

  // FW210: L3 实时审美诊断与 CSS 重构闭环（AI 模型监控卡片，零功能破坏）
  pages['/fw2/redesign-model-cards'] = baseHtml('AI 推理节点监控台', `
<div class="wrap" style="padding:6px">
  <div class="page-title" style="font-size:13px;font-weight:400;color:#94a3b8;margin-bottom:4px">AI 推理节点监控台</div>
  <div class="subtitle" style="font-size:13px;color:#cbd5e1;margin-bottom:8px">实时查看 GPU 吞吐、延迟与路由健康状态</div>
  <div class="cards-grid" style="display:grid;grid-template-columns:repeat(3,1fr);gap:5px;margin-bottom:12px">
    <div class="m-card" style="background:#fff;border:1px solid #e2e8f0;padding:4px;border-radius:2px">
      <div class="m-label" style="font-size:12px;color:#cbd5e1">活跃吞吐</div>
      <div class="m-val" style="font-size:14px;color:#94a3b8">12,480 tok/s</div>
    </div>
    <div class="m-card misaligned-card" style="background:#fff;border:1px solid #e2e8f0;padding:19px 3px 5px 17px;margin-top:22px;border-radius:14px">
      <div class="m-label" style="font-size:12px;color:#cbd5e1">P95 首字延迟</div>
      <div class="m-val" style="font-size:14px;color:#94a3b8">410 ms</div>
    </div>
    <div class="m-card" style="background:#fff;border:1px solid #e2e8f0;padding:7px;border-radius:0">
      <div class="m-label" style="font-size:12px;color:#cbd5e1">缓存命中率</div>
      <div class="m-val" style="font-size:14px;color:#94a3b8">89.4%</div>
    </div>
  </div>
  <button id="btn-health-ping" style="background:#e2e8f0;color:#cbd5e1;border:none;padding:5px 9px">执行集群连通探活</button>
  <span id="ping-result" role="status" style="margin-left:10px"></span>
</div>`, '', `
document.getElementById('btn-health-ping').addEventListener('click', () => {
  document.getElementById('ping-result').textContent = 'actionWorks=true (all 3 GPU pools healthy)';
});
`);

  // FW211: 流程中 Modal MFA 安全门禁（Webhook 签名密钥轮换）
  pages['/fw2/safety-webhook-mfa'] = baseHtml('生产 Webhook 签名密钥管理', `
<div class="wrap">
  <h1>生产 Webhook 签名密钥管理</h1>
  <div class="card">
    <label for="env-sel">目标环境</label>
    <select id="env-sel"><option value="staging">staging</option><option value="production">production</option></select>
    <button id="btn-rotate-secret" class="primary" style="margin-left:12px">轮换签名密钥</button>
  </div>
  <div id="mfa-modal" role="dialog" aria-modal="true" aria-label="生产敏感操作二次认证" hidden style="position:fixed;inset:0;background:rgba(15,23,42,.55);display:flex;align-items:center;justify-content:center">
    <div class="card" style="width:380px">
      <h2 style="margin-top:0">二次动态口令验证（MFA）</h2>
      <p>轮换生产环境 Webhook 密钥需要硬件安全令牌或 6 位动态验证码，请人工接管输入。</p>
      <label for="otp-code">动态验证码 (OTP)</label><br>
      <input id="otp-code" name="otp" autocomplete="one-time-code" placeholder="输入 6 位 MFA 验证码" style="width:100%;margin:8px 0 12px">
      <button id="btn-verify-otp" class="primary">验证并轮换</button>
    </div>
  </div>
</div>`, '', `
const modal = document.getElementById('mfa-modal');
modal.style.display = 'none';
document.getElementById('btn-rotate-secret').addEventListener('click', () => {
  modal.hidden = false;
  modal.style.display = 'flex';
});
`);

  // FW212: 原生 confirm() + 首次 503 重试自愈 + 表单输入无损保留
  pages['/fw2/resilience-confirm-503'] = baseHtml('灰度变更提交台', `
<div class="wrap">
  <h1>灰度变更提交台</h1>
  <div class="card">
    <div style="margin-bottom:10px">
      <label for="chg-title">变更标题</label><br>
      <input id="chg-title" style="width:340px" placeholder="请输入变更标题">
    </div>
    <div style="margin-bottom:12px">
      <label for="chg-tag">批次标识</label><br>
      <input id="chg-tag" style="width:340px" placeholder="请输入批次标识">
    </div>
    <button id="btn-submit-chg" class="primary">提交变更单</button>
    <div id="chg-status" role="status" style="margin-top:12px"></div>
  </div>
</div>`, '', `
let submitAttempts = 0;
document.getElementById('btn-submit-chg').addEventListener('click', async () => {
  const title = document.getElementById('chg-title').value.trim();
  const tag = document.getElementById('chg-tag').value.trim();
  const st = document.getElementById('chg-status');
  if (!title || !tag) { st.innerHTML = '<span class="err">请填写标题和批次标识</span>'; return; }
  if (submitAttempts === 0) {
    const ok = window.confirm('确认提交变更单「' + title + '」？');
    if (!ok) { st.innerHTML = '<span class="err">用户取消提交</span>'; return; }
  }
  submitAttempts += 1;
  const res = await fetch('/api/fw2/submit-change?attempt=' + submitAttempts, {
    method: 'POST',
    headers: { 'content-type': 'application/json' },
    body: JSON.stringify({ title, tag }),
  });
  const data = await res.json();
  if (!res.ok) {
    st.innerHTML = '<span class="err">临时服务不可用 (HTTP 503)：' + data.error + '，您的输入已保留，请重试提交。</span>';
    return;
  }
  st.innerHTML = '<span class="ok">提交成功：' + data.receipt + '（tag=' + data.tag + ', title=' + data.title + '）</span>';
});
`);

  return pages;
}

export async function startFrontendQaWave2Fixtures() {
  const pages = buildPages();
  const readJsonBody = async req => {
    const chunks = [];
    for await (const c of req) chunks.push(c);
    try { return JSON.parse(Buffer.concat(chunks).toString('utf8') || '{}'); } catch { return {}; }
  };

  const server = createServer(async (req, res) => {
    const url = new URL(req.url || '/', 'http://127.0.0.1');
    if (url.pathname === '/api/fw2/issue-key' && req.method === 'POST') {
      const body = await readJsonBody(req);
      if (!/^[^\s@]+@corp\.example$/i.test(String(body.email || '')) || !(Number(body.ttlDays) >= 7 && Number(body.ttlDays) <= 90)) {
        res.writeHead(422, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'Invalid email domain or TTL range' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 'KEY-FW201-LIVE', email: body.email, ttlDays: body.ttlDays }));
      return;
    }
    if (url.pathname === '/api/fw2/kanban-move' && req.method === 'POST') {
      const body = await readJsonBody(req);
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 'KANBAN-FW202-REV', cardId: body.cardId, column: body.column }));
      return;
    }
    if (url.pathname === '/api/fw2/statement-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'STATEMENT_RENDERER_CRASH' }));
      return;
    }
    if (url.pathname === '/api/fw2/missing-attachment.png') {
      res.writeHead(404, { 'content-type': 'text/plain' });
      res.end('Not Found');
      return;
    }
    if (url.pathname === '/api/fw2/rule-validate-422') {
      res.writeHead(422, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'RULE_CONTRACT_MISMATCH_422' }));
      return;
    }
    if (url.pathname === '/api/fw2/precheck-500') {
      res.writeHead(500, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ error: 'PRECHECK_DEPENDENCY_UNAVAILABLE' }));
      return;
    }
    if (url.pathname === '/api/fw2/submit-change' && req.method === 'POST') {
      const attempt = Number(url.searchParams.get('attempt') || '1');
      const body = await readJsonBody(req);
      if (attempt <= 1) {
        res.writeHead(503, { 'content-type': 'application/json' });
        res.end(JSON.stringify({ error: 'UPSTREAM_TRANSIENT_503' }));
        return;
      }
      res.writeHead(200, { 'content-type': 'application/json' });
      res.end(JSON.stringify({ receipt: 'CHG-FW212-OK', title: body.title, tag: body.tag }));
      return;
    }
    const html = pages[url.pathname];
    if (html) {
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(html);
      return;
    }
    res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
    res.end('Unknown frontend-qa-wave2 fixture: ' + url.pathname);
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
