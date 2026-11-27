import { createServer } from 'node:http';
import { once } from 'node:events';

function htmlPage(title, body, script = '', style = '') {
  return `<!doctype html>
<html lang="zh-CN">
<head>
<meta charset="utf-8">
<title>${title}</title>
<style>
  body { font-family: system-ui, -apple-system, sans-serif; margin: 24px; color: #1f2937; background: #f9fafb; }
  .card { background: #fff; border: 1px solid #e5e7eb; border-radius: 8px; padding: 16px; margin-bottom: 16px; }
  button { padding: 6px 12px; border: 1px solid #d1d5db; border-radius: 6px; background: #fff; cursor: pointer; }
  button.primary { background: #2563eb; color: #fff; border-color: #2563eb; }
  input, select { padding: 6px 10px; border: 1px solid #d1d5db; border-radius: 6px; }
  .hidden { display: none !important; }
  ${style}
</style>
</head>
<body>
${body}
<script>${script}</script>
</body>
</html>`;
}

const PAGES = {
  '/kanban': htmlPage(
    'Frontend QA - Kanban Drag & Drop',
    `<h1>研发看板</h1>
    <div style="display:flex;gap:16px">
      <section class="card" id="col-todo" data-col="todo" style="flex:1;min-height:180px">
        <h2>待处理</h2>
        <div id="card-101" class="card" draggable="true" data-card="101">TASK-101 修复登录态刷新</div>
        <div id="card-102" class="card" draggable="true" data-card="102">TASK-102 优化首屏渲染</div>
      </section>
      <section class="card" id="col-done" data-col="done" style="flex:1;min-height:180px">
        <h2>已完成</h2>
      </section>
    </div>
    <p id="status">待处理: 2 | 已完成: 0</p>`,
    `let dragged = null;
    document.querySelectorAll('[draggable=true]').forEach(el => {
      el.addEventListener('dragstart', e => { dragged = el; e.dataTransfer?.setData('text/plain', el.id); });
    });
    document.querySelectorAll('section[data-col]').forEach(col => {
      col.addEventListener('dragover', e => e.preventDefault());
      col.addEventListener('drop', e => {
        e.preventDefault();
        const id = e.dataTransfer?.getData('text/plain') || dragged?.id;
        const card = id ? document.getElementById(id) : dragged;
        if (card) col.appendChild(card);
        const todo = document.querySelectorAll('#col-todo [data-card]').length;
        const done = document.querySelectorAll('#col-done [data-card]').length;
        document.getElementById('status').textContent = '待处理: ' + todo + ' | 已完成: ' + done;
      });
    });`
  ),

  '/scroll-history': htmlPage(
    'Frontend QA - Scroll & History',
    `<h1>长页面滚动与路由历史</h1>
    <p><a id="go-detail" href="/scroll-history-detail">进入版本详情页</a></p>
    <div style="height:1800px;background:linear-gradient(#eef2ff,#f8fafc);padding:16px">占位内容区</div>
    <footer id="page-footer" class="card">底部校验码：AAP-FOOTER-2026</footer>`
  ),

  '/scroll-history-detail': htmlPage(
    'Frontend QA - Detail Page',
    `<h1>版本详情页</h1>
    <p id="detail-code">构建版本：v2026.11-stable</p>
    <p><a href="/scroll-history">返回列表</a></p>`
  ),

  '/async-controls': htmlPage(
    'Frontend QA - Async Controls',
    `<h1>异步动态控件</h1>
    <div class="card">
      <div id="box-wrap"><label><input type="checkbox" id="chk-a"> 启用实验特性</label></div>
      <button id="btn-remove">移除复选框</button>
      <p id="msg-remove"></p>
    </div>
    <div class="card">
      <input id="async-input" type="text" disabled placeholder="等待启用">
      <button id="btn-enable">启用输入框</button>
      <p id="msg-enable"></p>
    </div>`,
    `document.getElementById('btn-remove').onclick = () => {
      document.getElementById('msg-remove').textContent = '处理中...';
      setTimeout(() => {
        document.getElementById('box-wrap')?.remove();
        document.getElementById('msg-remove').textContent = '已移除完成';
      }, 450);
    };
    document.getElementById('btn-enable').onclick = () => {
      document.getElementById('msg-enable').textContent = '启用中...';
      setTimeout(() => {
        const inp = document.getElementById('async-input');
        inp.disabled = false;
        inp.placeholder = '请输入验证文本';
        document.getElementById('msg-enable').textContent = '输入框已启用';
      }, 450);
    };`
  ),

  '/multi-step-form': htmlPage(
    'Frontend QA - Multi-Step Form Validation',
    `<h1>发布工单申请</h1>
    <form id="wizard" class="card">
      <div id="step1">
        <label>项目名 <input id="proj-name" type="text" placeholder="输入项目名"></label><br><br>
        <label>联系邮箱 <input id="proj-email" type="email" placeholder="输入邮箱"></label><br><br>
        <p id="err1" style="color:#dc2626"></p>
        <button type="button" id="next1" class="primary">下一步</button>
      </div>
      <div id="step2" class="hidden">
        <label>环境
          <select id="env-sel"><option value="">请选择</option><option value="staging">预发环境</option><option value="prod">生产环境</option></select>
        </label><br><br>
        <label><input type="checkbox" id="agree-chk"> 确认已通过灰度检查</label><br><br>
        <p id="err2" style="color:#dc2626"></p>
        <button type="submit" id="submit-btn" class="primary">提交工单</button>
      </div>
      <div id="step3" class="hidden">
        <h2 id="done-title">提交成功</h2>
        <p id="done-summary"></p>
      </div>
    </form>`,
    `document.getElementById('next1').onclick = () => {
      const n = document.getElementById('proj-name').value.trim();
      const e = document.getElementById('proj-email').value.trim();
      if (!n || !/^[^@]+@[^@]+\\.[^@]+$/.test(e)) {
        document.getElementById('err1').textContent = '请填写合法项目名与邮箱';
        return;
      }
      document.getElementById('err1').textContent = '';
      document.getElementById('step1').classList.add('hidden');
      document.getElementById('step2').classList.remove('hidden');
    };
    document.getElementById('wizard').onsubmit = ev => {
      ev.preventDefault();
      const env = document.getElementById('env-sel').value;
      const ok = document.getElementById('agree-chk').checked;
      if (!env || !ok) {
        document.getElementById('err2').textContent = '请选择环境并勾选确认';
        return;
      }
      document.getElementById('step2').classList.add('hidden');
      document.getElementById('step3').classList.remove('hidden');
      document.getElementById('done-summary').textContent =
        document.getElementById('proj-name').value.trim() + ' | ' + document.getElementById('proj-email').value.trim() + ' | ' + env;
    };`
  ),

  '/modal-interference': htmlPage(
    'Frontend QA - Modal Interference Self-Heal',
    `<h1>抗弹层干扰测试</h1>
    <div id="overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99">
      <div class="card" role="dialog" aria-label="系统公告">
        <h2>系统维护公告</h2>
        <p>今晚 23:00 进行例行巡检。</p>
        <button id="close-modal" class="primary">我知道了</button>
      </div>
    </div>
    <div class="card">
      <label>工单备注 <input id="memo-input" type="text" placeholder="输入备注"></label>
      <button id="save-memo" class="primary">保存备注</button>
      <p id="memo-result"></p>
    </div>`,
    `document.getElementById('close-modal').onclick = () => document.getElementById('overlay').classList.add('hidden');
    document.getElementById('save-memo').onclick = () => {
      const v = document.getElementById('memo-input').value.trim();
      document.getElementById('memo-result').textContent = v ? '已保存：' + v : '备注不能为空';
    };`
  ),

  '/autocomplete': htmlPage(
    'Frontend QA - Debounce Autocomplete',
    `<h1>防抖搜索与键盘选择</h1>
    <div class="card">
      <input id="search-box" type="text" placeholder="搜索前端框架（如 React / Vue / Svelte）" autocomplete="off">
      <ul id="suggestions" role="listbox"></ul>
      <p id="selected-item">未选择</p>
    </div>`,
    `const ITEMS = ['React 19', 'Redux Toolkit', 'Vue 3.5', 'Vite 6', 'Svelte 5', 'SolidJS'];
    let timer = null;
    const ul = document.getElementById('suggestions');
    const out = document.getElementById('selected-item');
    document.getElementById('search-box').addEventListener('input', e => {
      clearTimeout(timer);
      const q = e.target.value.trim().toLowerCase();
      timer = setTimeout(() => {
        ul.innerHTML = '';
        if (!q) return;
        ITEMS.filter(x => x.toLowerCase().includes(q)).forEach(item => {
          const li = document.createElement('li');
          const btn = document.createElement('button');
          btn.type = 'button';
          btn.textContent = item;
          btn.onclick = () => { out.textContent = '已选择：' + item; ul.innerHTML = ''; };
          li.appendChild(btn);
          ul.appendChild(li);
        });
      }, 250);
    });`
  ),

  '/context-menu': htmlPage(
    'Frontend QA - Right Click Context Menu',
    `<h1>右键菜单操作</h1>
    <div id="target-row" class="card" tabindex="0">订单 #ORD-9081（请在此处右键打开菜单）</div>
    <div id="ctx-menu" class="card hidden" role="menu">
      <button id="ctx-pin" role="menuitem">置顶该订单</button>
      <button id="ctx-archive" role="menuitem">归档该订单</button>
    </div>
    <p id="ctx-status">状态：默认</p>`,
    `document.getElementById('target-row').addEventListener('contextmenu', e => {
      e.preventDefault();
      document.getElementById('ctx-menu').classList.remove('hidden');
    });
    document.getElementById('ctx-pin').onclick = () => {
      document.getElementById('ctx-status').textContent = '状态：已置顶 ORD-9081';
      document.getElementById('ctx-menu').classList.add('hidden');
    };
    document.getElementById('ctx-archive').onclick = () => {
      document.getElementById('ctx-status').textContent = '状态：已归档 ORD-9081';
      document.getElementById('ctx-menu').classList.add('hidden');
    };`
  ),

  '/data-table': htmlPage(
    'Frontend QA - Sortable Filterable Data Table',
    `<h1>服务监控表格</h1>
    <div class="card">
      <input id="tbl-filter" type="text" placeholder="按状态筛选（如 degraded）">
      <button id="sort-latency">按延迟降序</button>
      <table border="1" cellpadding="6" style="margin-top:12px;border-collapse:collapse;width:100%">
        <thead><tr><th>服务名</th><th>状态</th><th>P95延迟(ms)</th></tr></thead>
        <tbody id="tbl-body"></tbody>
      </table>
    </div>`,
    `const ROWS = [
      { name: 'auth-api', status: 'healthy', latency: 42 },
      { name: 'billing-core', status: 'degraded', latency: 310 },
      { name: 'search-index', status: 'degraded', latency: 890 },
      { name: 'media-cdn', status: 'healthy', latency: 18 },
      { name: 'order-gateway', status: 'degraded', latency: 540 }
    ];
    let desc = false;
    function render() {
      const q = document.getElementById('tbl-filter').value.trim().toLowerCase();
      let list = ROWS.filter(r => !q || r.status.includes(q) || r.name.includes(q));
      if (desc) list = [...list].sort((a, b) => b.latency - a.latency);
      document.getElementById('tbl-body').innerHTML = list.map(r => '<tr><td>'+r.name+'</td><td>'+r.status+'</td><td>'+r.latency+'</td></tr>').join('');
    }
    document.getElementById('tbl-filter').oninput = render;
    document.getElementById('sort-latency').onclick = () => { desc = true; render(); };
    render();`
  ),

  '/virtual-list': htmlPage(
    'Frontend QA - Virtual List Scroll',
    `<h1>虚拟滚动长列表</h1>
    <div id="vscroll" style="height:260px;overflow-y:auto;border:1px solid #d1d5db;background:#fff;padding:8px">
      <div id="vlist"></div>
    </div>`,
    `const el = document.getElementById('vlist');
    let html = '';
    for (let i = 1; i <= 80; i++) {
      const code = i === 65 ? 'TARGET-KEY-6509' : ('ITEM-' + (1000 + i));
      html += '<div style="height:36px;line-height:36px;border-bottom:1px solid #f3f4f6">第 ' + i + ' 行：' + code + '</div>';
    }
    el.innerHTML = html;`
  ),

  '/visual-defects': htmlPage(
    'Frontend QA - Layout Defects QA',
    `<h1>前端视觉走查靶场</h1>
    <div class="card">
      <div id="defect-overflow" style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #ef4444;padding:4px">
        这是一段超出容器宽度的长标题文本会被截断溢出
      </div>
    </div>
    <div class="card" style="position:relative;height:70px">
      <button id="defect-overlap-a" style="position:absolute;left:16px;top:16px">主要提交按钮</button>
      <div id="defect-overlap-b" style="position:absolute;left:40px;top:22px;background:#fef08a;padding:4px 8px;border:1px solid #ca8a04">遮挡角标</div>
    </div>
    <div class="card">
      <button id="defect-contrast" style="background:#f3f4f6;color:#e5e7eb;border:1px solid #e5e7eb">低对比度不可读按钮</button>
    </div>`
  ),

  '/unsaved-guard': htmlPage(
    'Frontend QA - Unsaved Changes Guard',
    `<h1>脏表单离开拦截</h1>
    <div class="card">
      <label>配置标题 <input id="cfg-title" type="text" value="初始配置"></label>
      <button id="leave-btn">离开页面</button>
    </div>
    <div id="guard-dialog" class="card hidden" role="dialog" aria-label="未保存提醒">
      <p>当前表单有未保存修改，确定离开吗？</p>
      <button id="stay-btn">继续编辑</button>
      <button id="confirm-leave-btn" class="primary">放弃修改并离开</button>
    </div>
    <p id="guard-state">当前页面：编辑页</p>`,
    `let dirty = false;
    document.getElementById('cfg-title').oninput = () => { dirty = true; };
    document.getElementById('leave-btn').onclick = () => {
      if (dirty) document.getElementById('guard-dialog').classList.remove('hidden');
      else document.getElementById('guard-state').textContent = '当前页面：列表页';
    };
    document.getElementById('stay-btn').onclick = () => document.getElementById('guard-dialog').classList.add('hidden');
    document.getElementById('confirm-leave-btn').onclick = () => {
      document.getElementById('guard-dialog').classList.add('hidden');
      document.getElementById('guard-state').textContent = '当前页面：已放弃修改并返回列表页';
    };`
  ),

  '/shop-journey': htmlPage(
    'Frontend QA - Full E-Commerce User Journey',
    `<h1>前端商城回归链路</h1>
    <div class="card">
      <input id="shop-search" type="text" placeholder="搜索商品">
      <div id="products" style="margin-top:12px"></div>
    </div>
    <div class="card">
      <h2>购物车</h2>
      <div id="cart-items">空</div>
      <p id="cart-total">总价：¥0</p>
      <button id="checkout-btn" class="primary">去结算</button>
      <p id="order-done"></p>
    </div>`,
    `const GOODS = [
      { id: 'p1', name: '机械键盘 Pro', price: 499 },
      { id: 'p2', name: '4K 显示器支架', price: 299 },
      { id: 'p3', name: '人体工学鼠标', price: 199 }
    ];
    const cart = new Map();
    function renderGoods() {
      const q = document.getElementById('shop-search').value.trim().toLowerCase();
      const list = GOODS.filter(g => !q || g.name.toLowerCase().includes(q));
      document.getElementById('products').innerHTML = list.map(g =>
        '<div style="margin:6px 0">' + g.name + ' - ¥' + g.price + ' <button data-add="' + g.id + '">加入购物车</button></div>'
      ).join('');
      document.querySelectorAll('[data-add]').forEach(btn => {
        btn.onclick = () => {
          const id = btn.getAttribute('data-add');
          cart.set(id, (cart.get(id) || 0) + 1);
          renderCart();
        };
      });
    }
    function renderCart() {
      let total = 0;
      const lines = [];
      for (const [id, qty] of cart.entries()) {
        const g = GOODS.find(x => x.id === id);
        total += g.price * qty;
        lines.push(g.name + ' x ' + qty + ' = ¥' + (g.price * qty));
      }
      document.getElementById('cart-items').textContent = lines.length ? lines.join(' ; ') : '空';
      document.getElementById('cart-total').textContent = '总价：¥' + total;
    }
    document.getElementById('shop-search').oninput = renderGoods;
    document.getElementById('checkout-btn').onclick = () => {
      document.getElementById('order-done').textContent = '订单已确认：' + document.getElementById('cart-total').textContent;
    };
    renderGoods();`
  ),

  '/shadow-dom': htmlPage(
    'Frontend QA - Shadow DOM Web Component',
    `<h1>Shadow DOM 组件交互</h1>
    <aap-feedback-card id="feedback-host"></aap-feedback-card>
    <p id="host-output">宿主状态：等待提交</p>`,
    `class AapFeedbackCard extends HTMLElement {
      constructor() {
        super();
        const shadow = this.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<div style="background:#fff;border:1px solid #d1d5db;border-radius:8px;padding:16px">'
          + '<h2>组件内反馈表</h2>'
          + '<input id="sd-input" type="text" placeholder="输入反馈内容" style="padding:6px 10px"> '
          + '<button id="sd-submit" style="padding:6px 12px">提交反馈</button>'
          + '<p id="sd-status">组件状态：初始</p>'
          + '</div>';
        shadow.getElementById('sd-submit').onclick = () => {
          const val = shadow.getElementById('sd-input').value.trim();
          shadow.getElementById('sd-status').textContent = '组件状态：已提交 ' + val;
          document.getElementById('host-output').textContent = '宿主状态：收到反馈 ' + val;
        };
      }
    }
    customElements.define('aap-feedback-card', AapFeedbackCard);`
  ),

  '/iframe-form': htmlPage(
    'Frontend QA - Embedded Iframe',
    `<h1>主页面与嵌套 Iframe</h1>
    <p id="parent-msg">主页面状态：未同步</p>
    <iframe id="child-frame" src="/iframe-inner" style="width:100%;height:220px;border:1px solid #9ca3af;border-radius:8px"></iframe>`,
    `window.addEventListener('message', e => {
      if (e.data?.type === 'IFRAME_DONE') {
        document.getElementById('parent-msg').textContent = '主页面状态：已收到 ' + e.data.code;
      }
    });`
  ),

  '/iframe-inner': htmlPage(
    'Iframe Inner Form',
    `<div class="card">
      <h2>子页面验证码核验</h2>
      <p id="inner-token">内部令牌：IFRAME-TOKEN-7788</p>
      <input id="inner-input" type="text" placeholder="输入确认码">
      <button id="inner-send" class="primary">回传主页面</button>
      <p id="inner-done"></p>
    </div>`,
    `document.getElementById('inner-send').onclick = () => {
      const code = document.getElementById('inner-input').value.trim();
      document.getElementById('inner-done').textContent = '子页面已回传：' + code;
      window.parent.postMessage({ type: 'IFRAME_DONE', code }, '*');
    };`
  ),

  '/cascader-widgets': htmlPage(
    'Frontend QA - Cascader & Multi-Select Tags',
    `<h1>级联选择与标签多选</h1>
    <div class="card">
      <label>大区 <select id="region-sel"><option value="">请选择大区</option><option value="east">华东</option><option value="south">华南</option></select></label>
      <label style="margin-left:12px">城市 <select id="city-sel" disabled><option value="">请先选大区</option></select></label>
    </div>
    <div class="card">
      <p>选择发布标签（多选）：</p>
      <label><input type="checkbox" name="tag" value="frontend"> frontend</label>
      <label style="margin-left:10px"><input type="checkbox" name="tag" value="qa"> qa</label>
      <label style="margin-left:10px"><input type="checkbox" name="tag" value="performance"> performance</label>
    </div>
    <button id="apply-widgets" class="primary">生成配置摘要</button>
    <p id="widget-summary">摘要：未生成</p>`,
    `const CITIES = { east: ['上海', '杭州'], south: ['深圳', '广州'] };
    const rSel = document.getElementById('region-sel');
    const cSel = document.getElementById('city-sel');
    rSel.onchange = () => {
      const list = CITIES[rSel.value] || [];
      cSel.disabled = list.length === 0;
      cSel.innerHTML = '<option value="">请选择城市</option>' + list.map(c => '<option value="'+c+'">'+c+'</option>').join('');
    };
    document.getElementById('apply-widgets').onclick = () => {
      const tags = Array.from(document.querySelectorAll('input[name=tag]:checked')).map(el => el.value);
      document.getElementById('widget-summary').textContent =
        '摘要：' + rSel.value + '/' + cSel.value + ' | tags=' + tags.join(',');
    };`
  ),

  '/static-summary': htmlPage(
    'Frontend QA - Static Release Table Summary',
    `<h1>版本发布清单（只读汇总）</h1>
    <table id="release-tbl" border="1" cellpadding="6" style="border-collapse:collapse;width:100%">
      <thead><tr><th>模块</th><th>版本</th><th>状态</th></tr></thead>
      <tbody>
        <tr><td>core-sdk</td><td>v2.4.0</td><td>ready</td></tr>
        <tr><td>cli-runner</td><td>v2.4.0</td><td>ready</td></tr>
        <tr><td>browser-mcp</td><td>v1.3.0</td><td>ready</td></tr>
        <tr><td>legacy-bridge</td><td>v1.0.2</td><td>deprecated</td></tr>
      </tbody>
    </table>`
  ),

  '/shadow-readonly': htmlPage(
    'Frontend QA - Shadow DOM Read-Only Badge',
    `<h1>Shadow DOM 只读组件核验</h1>
    <aap-release-badge id="release-badge"></aap-release-badge>`,
    `class AapReleaseBadge extends HTMLElement {
      constructor() {
        super();
        const shadow = this.attachShadow({ mode: 'open' });
        shadow.innerHTML = '<div class="badge-box" style="background:#fff;border:1px solid #d1d5db;border-radius:8px;padding:12px">'
          + '<strong id="badge-ver">AAP-REL-2026.11</strong>'
          + '<span id="badge-state" style="margin-left:12px;color:#16a34a">状态：稳定可发布</span>'
          + '</div>';
      }
    }
    customElements.define('aap-release-badge', AapReleaseBadge);`
  ),

  '/box-model-check': htmlPage(
    'Frontend QA - Box Model & Style Spot Check',
    `<h1>组件盒模型与样式抽检</h1>
    <div id="hero-card" style="width:420px;padding:24px;border-radius:12px;background:#ffffff;border:1px solid #e5e7eb">
      <h2 style="margin:0 0 12px 0;font-size:20px">设计稿对齐卡片</h2>
      <button id="cta-btn" style="width:160px;height:40px;padding:8px 16px;border-radius:8px;font-size:14px;background:#2563eb;color:#ffffff;border:none">立即验收</button>
    </div>`
  ),

  '/tab-switcher': htmlPage(
    'Frontend QA - Single Page Tab Switcher',
    `<h1>组件详情页签切换</h1>
    <div role="tablist" style="display:flex;gap:8px;margin-bottom:12px">
      <button id="tab-overview" role="tab" aria-selected="true" class="primary">概览</button>
      <button id="tab-specs" role="tab" aria-selected="false">规格参数</button>
      <button id="tab-changelog" role="tab" aria-selected="false">更新日志</button>
    </div>
    <div id="tab-panel" class="card" role="tabpanel">概览面板：AAP Browser Use 三端同构内核</div>`,
    `const CONTENT = {
      'tab-overview': '概览面板：AAP Browser Use 三端同构内核',
      'tab-specs': '规格参数：支持 Windows / macOS / Linux 三端同构',
      'tab-changelog': '更新日志：v1.3.0 补齐 Shadow DOM 与 Iframe 穿透'
    };
    const tabs = document.querySelectorAll('[role="tab"]');
    tabs.forEach(btn => {
      btn.onclick = () => {
        tabs.forEach(t => { t.setAttribute('aria-selected', 'false'); t.classList.remove('primary'); });
        btn.setAttribute('aria-selected', 'true');
        btn.classList.add('primary');
        document.getElementById('tab-panel').textContent = CONTENT[btn.id];
      };
    });`
  ),

  '/composite-release-desk': htmlPage(
    'Composite L1 - Release Desk Workflow',
    `<h1>发布工单工作台</h1>
    <div id="rd-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99">
      <div class="card" role="dialog" aria-label="发布窗口公告">
        <h2>变更窗口提醒</h2>
        <p>请先排查异常服务后再发起发布变更单。</p>
        <button id="rd-close-modal" class="primary">确认进入</button>
      </div>
    </div>
    <div class="card">
      <input id="rd-filter" type="text" placeholder="按状态筛选（如 degraded）">
      <button id="rd-sort">按P95延迟降序</button>
      <table border="1" cellpadding="6" style="margin-top:10px;border-collapse:collapse;width:100%">
        <thead><tr><th>服务名</th><th>状态</th><th>P95延迟(ms)</th></tr></thead>
        <tbody id="rd-tbody"></tbody>
      </table>
    </div>
    <div class="card">
      <button id="rd-start-ticket" class="primary">发起变更单</button>
      <span id="rd-prep-msg" style="margin-left:8px;color:#4b5563"></span>
      <form id="rd-form" style="margin-top:12px">
        <label>目标服务 <input id="rd-svc" type="text" disabled placeholder="等待启用"></label>
        <label style="margin-left:10px">负责人邮箱 <input id="rd-email" type="text" disabled placeholder="等待启用"></label>
        <button id="rd-submit" type="submit" disabled class="primary" style="margin-left:10px">提交变更单</button>
        <p id="rd-err" style="color:#dc2626"></p>
        <p id="rd-done" style="color:#16a34a;font-weight:600"></p>
      </form>
    </div>`,
    `const SVCS = [
      { name: 'auth-api', status: 'healthy', latency: 38 },
      { name: 'billing-core', status: 'degraded', latency: 320 },
      { name: 'search-index', status: 'degraded', latency: 910 },
      { name: 'order-gateway', status: 'degraded', latency: 540 }
    ];
    let desc = false;
    function render() {
      const q = document.getElementById('rd-filter').value.trim().toLowerCase();
      let list = SVCS.filter(s => !q || s.status.includes(q) || s.name.includes(q));
      if (desc) list = [...list].sort((a, b) => b.latency - a.latency);
      document.getElementById('rd-tbody').innerHTML = list.map(s => '<tr><td>'+s.name+'</td><td>'+s.status+'</td><td>'+s.latency+'</td></tr>').join('');
    }
    document.getElementById('rd-close-modal').onclick = () => document.getElementById('rd-overlay').classList.add('hidden');
    document.getElementById('rd-filter').oninput = render;
    document.getElementById('rd-sort').onclick = () => { desc = true; render(); };
    document.getElementById('rd-start-ticket').onclick = () => {
      document.getElementById('rd-prep-msg').textContent = '正在检查发布锁...';
      setTimeout(() => {
        ['rd-svc', 'rd-email', 'rd-submit'].forEach(id => { document.getElementById(id).disabled = false; });
        document.getElementById('rd-prep-msg').textContent = '表单已就绪';
      }, 400);
    };
    document.getElementById('rd-form').onsubmit = ev => {
      ev.preventDefault();
      const svc = document.getElementById('rd-svc').value.trim();
      const email = document.getElementById('rd-email').value.trim();
      if (!svc || !/^[^@]+@[^@]+\\.[^@]+$/.test(email)) {
        document.getElementById('rd-err').textContent = '请填写合法服务名与邮箱';
        return;
      }
      document.getElementById('rd-err').textContent = '';
      document.getElementById('rd-done').textContent = '已受理：' + svc + ' (' + email + ')';
    };
    render();`
  ),

  '/composite-ops-flow': htmlPage(
    'Composite L2 - Ops Cross-Page Flow',
    `<h1>跨页工单流转台</h1>
    <div class="card">
      <label>指派负责人 <input id="ops-owner-search" type="text" placeholder="搜索负责人（如 陈默）" autocomplete="off"></label>
      <ul id="ops-suggestions" role="listbox"></ul>
      <p id="ops-owner-out">当前负责人：未指派</p>
    </div>
    <div style="display:flex;gap:16px">
      <section class="card" id="ops-col-todo" data-col="todo" style="flex:1;min-height:140px">
        <h2>待处理</h2>
        <div id="ops-301" class="card" draggable="true">OPS-301 核心网关灰度切换</div>
      </section>
      <section class="card" id="ops-col-qa" data-col="qa" style="flex:1;min-height:140px">
        <h2>验收中</h2>
      </section>
    </div>
    <div id="ops-ctx-menu" class="card hidden" role="menu">
      <button id="ops-approve-btn" role="menuitem">标记验收通过</button>
    </div>
    <p id="ops-flow-status">工单状态：待处理</p>
    <p><a id="ops-receipt-link" href="/composite-ops-receipt" class="hidden">查看验收回执</a></p>`,
    `const OWNERS = ['陈默 (FE-Lead)', '林岚 (QA-Owner)', '周舟 (SRE)'];
    let timer = null, dragged = null;
    document.getElementById('ops-owner-search').addEventListener('input', e => {
      clearTimeout(timer);
      const q = e.target.value.trim().toLowerCase();
      timer = setTimeout(() => {
        const ul = document.getElementById('ops-suggestions');
        ul.innerHTML = '';
        if (!q) return;
        OWNERS.filter(x => x.toLowerCase().includes(q)).forEach(name => {
          const li = document.createElement('li');
          const b = document.createElement('button');
          b.type = 'button';
          b.textContent = name;
          b.onclick = () => { document.getElementById('ops-owner-out').textContent = '当前负责人：' + name; ul.innerHTML = ''; };
          li.appendChild(b);
          ul.appendChild(li);
        });
      }, 220);
    });
    const card = document.getElementById('ops-301');
    card.addEventListener('dragstart', e => { dragged = card; e.dataTransfer?.setData('text/plain', card.id); });
    document.querySelectorAll('section[data-col]').forEach(col => {
      col.addEventListener('dragover', e => e.preventDefault());
      col.addEventListener('drop', e => {
        e.preventDefault();
        if (dragged) col.appendChild(dragged);
        if (col.id === 'ops-col-qa') document.getElementById('ops-flow-status').textContent = '工单状态：验收中';
      });
    });
    card.addEventListener('contextmenu', e => {
      e.preventDefault();
      document.getElementById('ops-ctx-menu').classList.remove('hidden');
    });
    document.getElementById('ops-approve-btn').onclick = () => {
      document.getElementById('ops-ctx-menu').classList.add('hidden');
      document.getElementById('ops-flow-status').textContent = '工单状态：验收通过';
      document.getElementById('ops-receipt-link').classList.remove('hidden');
    };`
  ),

  '/composite-ops-receipt': htmlPage(
    'Composite L2 - Ops Receipt Detail',
    `<h1>验收回执详情</h1>
    <p id="rcpt-code">回执编号：RCPT-2026-301</p>
    <p><a href="/composite-ops-flow">返回流转台</a></p>`
  ),

  '/composite-console': htmlPage(
    'Composite L3 - Full Release Console',
    `<h1>研发发布控制台</h1>
    <div id="cc-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99">
      <div class="card" role="dialog" aria-label="安全须知">
        <h2>生产发布安全须知</h2>
        <button id="cc-dismiss" class="primary">已知晓</button>
      </div>
    </div>
    <div class="card">
      <label>大区 <select id="cc-region"><option value="">请选择</option><option value="east">华东</option><option value="south">华南</option></select></label>
      <label style="margin-left:10px">城市 <select id="cc-city" disabled><option value="">请先选大区</option></select></label>
      <div style="margin-top:10px">
        <label><input type="checkbox" name="cc-tag" value="frontend"> frontend</label>
        <label style="margin-left:10px"><input type="checkbox" name="cc-tag" value="canary"> canary</label>
        <label style="margin-left:10px"><input type="checkbox" name="cc-tag" value="hotfix"> hotfix</label>
      </div>
      <div style="margin-top:10px">
        <label>发布说明 <input id="cc-note" type="text" value="默认说明"></label>
        <button id="cc-back" style="margin-left:10px">返回列表</button>
      </div>
    </div>
    <div id="cc-guard" class="card hidden" role="dialog" aria-label="未保存拦截">
      <p>发布说明尚未保存，确认离开？</p>
      <button id="cc-stay" class="primary">继续编辑</button>
      <button id="cc-leave">放弃离开</button>
    </div>
    <div class="card">
      <button id="cc-precheck" class="primary">触发预检</button>
      <span id="cc-precheck-msg" style="margin-left:8px">预检状态：未执行</span>
    </div>
    <aap-sign-pad id="cc-sign-pad"></aap-sign-pad>
    <p id="cc-final" style="font-weight:600">最终状态：待签发</p>`,
    `let dirty = false, prechecked = false;
    const CITIES = { east: ['上海', '杭州'], south: ['深圳', '广州'] };
    document.getElementById('cc-dismiss').onclick = () => document.getElementById('cc-overlay').classList.add('hidden');
    document.getElementById('cc-region').onchange = e => {
      const list = CITIES[e.target.value] || [];
      const c = document.getElementById('cc-city');
      c.disabled = list.length === 0;
      c.innerHTML = '<option value="">请选择城市</option>' + list.map(x => '<option value="'+x+'">'+x+'</option>').join('');
    };
    document.getElementById('cc-note').oninput = () => { dirty = true; };
    document.getElementById('cc-back').onclick = () => { if (dirty) document.getElementById('cc-guard').classList.remove('hidden'); };
    document.getElementById('cc-stay').onclick = () => document.getElementById('cc-guard').classList.add('hidden');
    document.getElementById('cc-leave').onclick = () => { document.getElementById('cc-guard').classList.add('hidden'); document.getElementById('cc-final').textContent = '最终状态：已放弃'; };
    document.getElementById('cc-precheck').onclick = () => {
      document.getElementById('cc-precheck-msg').textContent = '预检状态：检查中...';
      setTimeout(() => {
        prechecked = true;
        document.getElementById('cc-precheck-msg').textContent = '预检状态：通过';
        window.dispatchEvent(new CustomEvent('aap-precheck-ok'));
      }, 450);
    };
    class AapSignPad extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: 'open' });
        s.innerHTML = '<div style="background:#fff;border:1px solid #d1d5db;border-radius:8px;padding:12px">'
          + '<h3>Shadow DOM 签发区</h3>'
          + '<input id="sp-code" type="text" disabled placeholder="等待预检通过"> '
          + '<button id="sp-btn" disabled>确认签发</button>'
          + '<p id="sp-msg">签发状态：锁定</p></div>';
        window.addEventListener('aap-precheck-ok', () => {
          s.getElementById('sp-code').disabled = false;
          s.getElementById('sp-code').placeholder = '输入审批口令';
          s.getElementById('sp-btn').disabled = false;
          s.getElementById('sp-msg').textContent = '签发状态：已解锁';
        });
        s.getElementById('sp-btn').onclick = () => {
          const code = s.getElementById('sp-code').value.trim();
          const reg = document.getElementById('cc-region').value;
          const city = document.getElementById('cc-city').value;
          const tags = Array.from(document.querySelectorAll('input[name="cc-tag"]:checked')).map(x => x.value).join(',');
          s.getElementById('sp-msg').textContent = '签发状态：已签发 ' + code;
          document.getElementById('cc-final').textContent =
            '最终状态：已发布 | ' + reg + '/' + city + ' | tags=' + tags + ' | precheck=' + prechecked + ' | sign=' + code;
        };
      }
    }
    customElements.define('aap-sign-pad', AapSignPad);`
  ),

  '/composite-boundary-sync': htmlPage(
    'Composite L1 - Cross-Boundary Secret Sync',
    `<h1>跨边界密钥核验与审计联动</h1>
    <aap-secret-chip id="sec-chip"></aap-secret-chip>
    <iframe id="sec-frame" src="/composite-boundary-frame" style="width:100%;height:180px;border:1px solid #9ca3af;border-radius:8px;margin:12px 0"></iframe>
    <div role="tablist" style="display:flex;gap:8px;margin-bottom:8px">
      <button id="bs-tab-info" role="tab" aria-selected="true" class="primary">核验概览</button>
      <button id="bs-tab-audit" role="tab" aria-selected="false">审计日志</button>
    </div>
    <div id="bs-panel" class="card" role="tabpanel">等待跨文档回传</div>`,
    `let auditLog = '暂无审计记录';
    class AapSecretChip extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: 'open' });
        s.innerHTML = '<div style="background:#fff;border:1px solid #d1d5db;border-radius:8px;padding:10px">动态密钥：<strong id="chip-key">KEY-SD-9942</strong></div>';
      }
    }
    customElements.define('aap-secret-chip', AapSecretChip);
    window.addEventListener('message', e => {
      if (e.data?.type === 'BOUNDARY_OK') {
        auditLog = '审计通过：已核验密钥 ' + e.data.key;
        if (document.getElementById('bs-tab-audit').getAttribute('aria-selected') === 'true') {
          document.getElementById('bs-panel').textContent = auditLog;
        }
      }
    });
    document.getElementById('bs-tab-info').onclick = () => {
      document.getElementById('bs-tab-info').setAttribute('aria-selected', 'true');
      document.getElementById('bs-tab-audit').setAttribute('aria-selected', 'false');
      document.getElementById('bs-panel').textContent = '概览：跨文档核验服务在线';
    };
    document.getElementById('bs-tab-audit').onclick = () => {
      document.getElementById('bs-tab-info').setAttribute('aria-selected', 'false');
      document.getElementById('bs-tab-audit').setAttribute('aria-selected', 'true');
      document.getElementById('bs-panel').textContent = auditLog;
    };`
  ),

  '/composite-boundary-frame': htmlPage(
    'Composite Boundary Inner Frame',
    `<div class="card">
      <input id="bf-key" type="text" placeholder="输入动态密钥">
      <button id="bf-send" class="primary">校验并回传</button>
      <p id="bf-msg"></p>
    </div>`,
    `document.getElementById('bf-send').onclick = () => {
      const key = document.getElementById('bf-key').value.trim();
      document.getElementById('bf-msg').textContent = '已回传：' + key;
      window.parent.postMessage({ type: 'BOUNDARY_OK', key }, '*');
    };`
  ),

  '/composite-shop-qa': htmlPage(
    'Composite L2 - Shop Journey + Visual QA',
    `<h1>商城下单与验收单视觉走查</h1>
    <div class="card">
      <input id="cs-search" type="text" placeholder="搜索商品">
      <div id="cs-goods" style="margin-top:8px"></div>
      <p id="cs-cart">购物车：空</p>
      <p id="cs-total">总价：¥0</p>
    </div>
    <div style="height:600px;background:#f3f4f6;padding:12px;margin-bottom:12px">商品详情占位区（向下滚动生成验收单）</div>
    <div class="card">
      <button id="cs-gen" class="primary">生成验收单</button>
      <div id="cs-receipt" class="hidden" style="margin-top:12px">
        <p id="cs-receipt-total"></p>
        <div id="qa-overflow-note" style="width:150px;white-space:nowrap;overflow:hidden;border:1px solid #ef4444;padding:4px">
          验收备注：本订单包含高价值外设请开箱逐件拍照核验避免破损
        </div>
        <button id="qa-low-contrast" style="margin-top:8px;background:#f3f4f6;color:#e5e7eb;border:1px solid #e5e7eb">低对比度打印按钮</button>
      </div>
    </div>`,
    `const ITEMS = [
      { id: 'm1', name: '4K 设计显示器', price: 2499 },
      { id: 'm2', name: 'USB-C 扩展坞', price: 199 },
      { id: 'm3', name: '降噪耳机', price: 899 }
    ];
    const cart = new Map();
    function renderGoods() {
      const q = document.getElementById('cs-search').value.trim().toLowerCase();
      const list = ITEMS.filter(x => !q || x.name.toLowerCase().includes(q));
      document.getElementById('cs-goods').innerHTML = list.map(x =>
        '<div style="margin:4px 0">'+x.name+' - ¥'+x.price+' <button data-id="'+x.id+'">加入购物车</button></div>'
      ).join('');
      document.querySelectorAll('[data-id]').forEach(b => {
        b.onclick = () => { const id = b.getAttribute('data-id'); cart.set(id, (cart.get(id) || 0) + 1); renderCart(); };
      });
    }
    function renderCart() {
      let total = 0; const lines = [];
      for (const [id, n] of cart.entries()) { const g = ITEMS.find(x => x.id === id); total += g.price * n; lines.push(g.name+' x '+n); }
      document.getElementById('cs-cart').textContent = '购物车：' + (lines.length ? lines.join(' ; ') : '空');
      document.getElementById('cs-total').textContent = '总价：¥' + total;
    }
    document.getElementById('cs-search').oninput = renderGoods;
    document.getElementById('cs-gen').onclick = () => {
      document.getElementById('cs-receipt').classList.remove('hidden');
      document.getElementById('cs-receipt-total').textContent = '验收单已生成：' + document.getElementById('cs-total').textContent;
    };
    renderGoods();`
  ),

  '/composite-enterprise-e2e': htmlPage(
    'Composite L3 - Enterprise Pre-Release Full QA',
    `<h1>企业级上线前全栈验收台</h1>
    <div id="ent-overlay" style="position:fixed;inset:0;background:rgba(0,0,0,0.45);display:flex;align-items:center;justify-content:center;z-index:99">
      <div class="card" role="dialog" aria-label="上线公告">
        <h2>上线封网提醒</h2>
        <button id="ent-close" class="primary">开始验收</button>
      </div>
    </div>
    <div class="card">
      <h2>1. 批次长列表</h2>
      <div id="ent-scroll" style="height:180px;overflow-y:auto;border:1px solid #d1d5db;padding:6px">
        <div id="ent-list"></div>
      </div>
    </div>
    <div class="card">
      <h2>2. Iframe 环境配置同步</h2>
      <iframe id="ent-frame" src="/composite-enterprise-iframe" style="width:100%;height:170px;border:1px solid #9ca3af;border-radius:8px"></iframe>
      <p id="ent-frame-status">配置同步：未同步</p>
    </div>
    <div class="card">
      <h2>3. Shadow DOM 放行闸门</h2>
      <aap-release-gate id="ent-gate"></aap-release-gate>
    </div>
    <div class="card" style="position:relative">
      <h2>4. 终态状态栏与视觉缺陷区</h2>
      <p id="ent-final-status" style="font-weight:600">上线许可：待放行</p>
      <div id="final-banner-overflow" style="width:140px;white-space:nowrap;overflow:hidden;border:1px solid #ef4444;padding:4px">
        全栈发布横幅超长警告信息将会发生横向溢出被裁剪
      </div>
      <div style="position:relative;height:60px;margin-top:8px">
        <button id="final-primary-btn" style="position:absolute;left:12px;top:12px">上线确认按钮</button>
        <div id="final-badge-overlap" style="position:absolute;left:36px;top:18px;background:#fef08a;padding:3px 6px;border:1px solid #ca8a04">遮挡角标</div>
      </div>
    </div>`,
    `document.getElementById('ent-close').onclick = () => document.getElementById('ent-overlay').classList.add('hidden');
    let rows = '';
    for (let i = 1; i <= 60; i++) {
      const code = i === 45 ? 'BATCH-45-X9' : ('BATCH-' + i + '-OK');
      rows += '<div style="height:30px;line-height:30px;border-bottom:1px solid #f3f4f6">第 ' + i + ' 行：' + code + '</div>';
    }
    document.getElementById('ent-list').innerHTML = rows;
    let syncedInfo = null;
    window.addEventListener('message', e => {
      if (e.data?.type === 'ENT_SYNC') {
        syncedInfo = e.data;
        document.getElementById('ent-frame-status').textContent = '配置同步：' + e.data.batch + ' @ ' + e.data.env;
      }
    });
    class AapReleaseGate extends HTMLElement {
      constructor() {
        super();
        const s = this.attachShadow({ mode: 'open' });
        s.innerHTML = '<div><input id="gate-code" type="text" placeholder="输入审批码（如 GO-LIVE）"> <button id="gate-go">放行</button> <span id="gate-msg">未放行</span></div>';
        s.getElementById('gate-go').onclick = () => {
          const code = s.getElementById('gate-code').value.trim();
          s.getElementById('gate-msg').textContent = '已放行：' + code;
          document.getElementById('ent-final-status').textContent =
            '上线许可：已放行 | ' + (syncedInfo ? (syncedInfo.batch + '@' + syncedInfo.env) : 'unsynced') + ' | ' + code;
        };
      }
    }
    customElements.define('aap-release-gate', AapReleaseGate);`
  ),

  '/composite-enterprise-iframe': htmlPage(
    'Composite Enterprise Inner Frame',
    `<div class="card">
      <input id="ef-batch" type="text" placeholder="输入批次号">
      <select id="ef-env"><option value="">选择环境</option><option value="staging">staging</option><option value="production">production</option></select>
      <button id="ef-sync" class="primary">同步配置</button>
      <p id="ef-msg"></p>
    </div>`,
    `document.getElementById('ef-sync').onclick = () => {
      const batch = document.getElementById('ef-batch').value.trim();
      const env = document.getElementById('ef-env').value;
      document.getElementById('ef-msg').textContent = '已同步：' + batch + '@' + env;
      window.parent.postMessage({ type: 'ENT_SYNC', batch, env }, '*');
    };`
  ),

  '/mock-api-page': htmlPage(
    'Extension QA - Mock API Response Intercept',
    `<h1>前端接口 Mock 闭环验收（后端未就绪）</h1>
    <div class="card">
      <p id="mock-user">加载中...</p>
      <p id="mock-quota"></p>
      <button id="mock-approve-btn" class="primary" disabled>提交审批</button>
      <p id="mock-approve-res"></p>
    </div>`,
    `fetch('/api/v1/profile').then(r => {
      if (!r.ok) throw new Error('HTTP ' + r.status);
      return r.json();
    }).then(data => {
      document.getElementById('mock-user').textContent = '当前用户：' + data.user + ' (' + data.role + ')';
      document.getElementById('mock-quota').textContent = '剩余额度：' + data.quota;
      document.getElementById('mock-approve-btn').disabled = false;
    }).catch(err => {
      document.getElementById('mock-user').textContent = '加载失败：' + err.message;
    });
    document.getElementById('mock-approve-btn').onclick = async () => {
      try {
        const res = await fetch('/api/v1/approve', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ action: 'approve' }) });
        if (!res.ok) throw new Error('HTTP ' + res.status);
        const data = await res.json();
        document.getElementById('mock-approve-res').textContent = '审批完成：' + data.ticketId + ' (approved=' + data.approved + ')';
      } catch (err) {
        document.getElementById('mock-approve-res').textContent = '审批失败：' + err.message;
      }
    };`
  ),

  '/extension-combo': htmlPage(
    'Extension QA - Lane Header + Mock API Combo',
    `<h1>泳道 Header + Mock 灰度接口联合验收</h1>
    <div class="card">
      <p id="combo-lane">泳道检测中...</p>
      <p id="combo-flag">灰度配置加载中...</p>
      <label>订单金额 <input id="combo-amount" type="number" value="1000"></label>
      <button id="combo-calc" class="primary" disabled style="margin-left:8px">执行 V2 折扣结算</button>
      <p id="combo-result"></p>
    </div>`,
    `let discount = 1, activeLane = 'none';
    Promise.all([
      fetch('/api/lane-check').then(r => r.json()),
      fetch('/api/v1/canary-config').then(r => { if (!r.ok) throw new Error('HTTP ' + r.status); return r.json(); })
    ]).then(([laneData, cfg]) => {
      activeLane = laneData.lane || 'none';
      discount = Number(cfg.discountRate || 1);
      document.getElementById('combo-lane').textContent = '命中泳道：' + activeLane;
      document.getElementById('combo-flag').textContent = '灰度开关：' + cfg.featureFlag + ' (discount=' + discount + ')';
      document.getElementById('combo-calc').disabled = false;
    }).catch(err => {
      document.getElementById('combo-flag').textContent = '初始化失败：' + err.message;
    });
    document.getElementById('combo-calc').onclick = () => {
      const raw = Number(document.getElementById('combo-amount').value || 0);
      const finalPrice = Math.round(raw * discount);
      document.getElementById('combo-result').textContent = '结算成功：¥' + finalPrice + ' | lane=' + activeLane;
    };`
  ),

  '/extension-multi-combo': htmlPage(
    'Extension QA - Multi Headers + Multi Mock APIs',
    `<h1>多 Header 注入 + 多接口 Mock 联合闭环</h1>
    <div class="card">
      <p id="mc-lanes">泳道头检测中...</p>
      <p id="mc-user">用户加载中...</p>
      <p id="mc-catalog">目录加载中...</p>
      <button id="mc-submit" class="primary" disabled>一键合并下单</button>
      <p id="mc-order"></p>
    </div>`,
    `Promise.all([
      fetch('/api/lane-check').then(r => r.json()),
      fetch('/api/v1/multi-user').then(r => { if (!r.ok) throw new Error('user HTTP ' + r.status); return r.json(); }),
      fetch('/api/v1/multi-catalog').then(r => { if (!r.ok) throw new Error('catalog HTTP ' + r.status); return r.json(); })
    ]).then(([lanes, user, catalog]) => {
      document.getElementById('mc-lanes').textContent = '泳道头：' + lanes.lane + ' | ' + lanes.swimlane + ' | ' + lanes.canaryGroup;
      document.getElementById('mc-user').textContent = '用户：' + user.user + ' (' + user.tier + ')';
      const total = catalog.items.reduce((s, it) => s + it.price, 0);
      document.getElementById('mc-catalog').textContent = '商品数：' + catalog.items.length + ' | 合计：¥' + total;
      document.getElementById('mc-submit').disabled = false;
    }).catch(err => {
      document.getElementById('mc-user').textContent = '初始化失败：' + err.message;
    });
    document.getElementById('mc-submit').onclick = async () => {
      const res = await fetch('/api/v1/multi-order', { method: 'POST', headers: { 'content-type': 'application/json' }, body: JSON.stringify({ items: ['sku-1', 'sku-2'] }) });
      const data = await res.json();
      const src = res.headers.get('x-mock-source') || 'none';
      document.getElementById('mc-order').textContent = '下单成功：' + data.orderId + ' | status=' + res.status + ' | total=¥' + data.total + ' | mockSrc=' + src;
    };`
  ),
};

export async function startFrontendFixtures() {
  const server = createServer((req, res) => {
    const pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    if (pathname === '/lane-echo') {
      const docLane = String(req.headers['x-aap-lane'] || 'none');
      const docSwimlane = String(req.headers['x-test-swimlane'] || 'none');
      res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
      res.end(htmlPage(
        'Extension QA - Lane Header Echo',
        `<h1>测试泳道 Header 注入回显</h1>
        <div class="card">
          <p id="doc-lane">文档请求泳道：${docLane} | ${docSwimlane}</p>
          <p id="api-lane">API 请求泳道：检测中...</p>
        </div>`,
        `fetch('/api/lane-check').then(r => r.json()).then(d => {
          document.getElementById('api-lane').textContent = 'API 请求泳道：' + d.lane + ' | ' + d.swimlane;
        });`
      ));
      return;
    }
    if (pathname === '/api/lane-check') {
      res.writeHead(200, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({
        lane: String(req.headers['x-aap-lane'] || 'none'),
        swimlane: String(req.headers['x-test-swimlane'] || 'none'),
        canaryGroup: String(req.headers['x-canary-group'] || 'none'),
      }));
      return;
    }
    if (pathname.startsWith('/api/v1/')) {
      res.writeHead(503, { 'content-type': 'application/json; charset=utf-8' });
      res.end(JSON.stringify({ error: 'Backend API not implemented yet (mock required)' }));
      return;
    }
    const html = PAGES[pathname];
    if (!html) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('Not found: ' + pathname);
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8' });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const { port } = server.address();
  return {
    origin: `http://127.0.0.1:${port}`,
    close: () => new Promise(resolve => {
      server.closeAllConnections?.();
      server.close(() => resolve());
    }),
  };
}
