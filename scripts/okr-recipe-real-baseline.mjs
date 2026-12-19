#!/usr/bin/env node
/**
 * AAP-OKR-RECIPE-REAL-01 —— 真实环境 Browser 配方零模型确定性回放基线。
 *
 * 口径（冻结）：
 * - 15 条 Browser 配方 × 每条 10 次 = 150 次真实尝试（分母固定，失败/超时/漂移/LLM 回退一律保留在分母内）；
 * - 每次尝试走真实链路：`openStateKernel` → `createAapHub` → `tryBrowserRecipeFastPath` → 下游 `browser_batch`
 *   → `mcp/browser_task/browser-batch.mjs` 的 `runBrowserBatch` → 隔离 headless Chrome 页面；
 * - `advanced.fallbackToL2=false`：任何需要回退 L2（Stagehand/LLM）的路径都按失败计，并显式拒绝该下游调用；
 * - 每次尝试使用独立临时 Chrome profile（`launchPersistentContext`），只访问 `http://127.0.0.1:<port>` 本地 fixture，
 *   非 fixture 请求一律 abort；结束后关闭 context 并删除 profile 目录，残留必须为 0；
 * - 至少覆盖 1 个真实中断/重入场景（同一 live session 上中断后重入，验证不重复提交）。
 *
 * 纯函数（配方集、fixture、分类、统计、校验、自检）不依赖任何第三方包，可被 `node --test` 直接导入；
 * 真实回放才动态加载 `zod` / `playwright-core`（缺依赖 fail-closed，不联网安装）。
 *
 * 用法：
 *   node scripts/okr-recipe-real-baseline.mjs --self-test
 *   node scripts/okr-recipe-real-baseline.mjs --json --out <evidence.json>
 */
import { createHash } from 'node:crypto';
import { execFileSync } from 'node:child_process';
import { once } from 'node:events';
import { existsSync, readFileSync } from 'node:fs';
import { lstat, mkdir, mkdtemp, readlink, rm, writeFile } from 'node:fs/promises';
import { createServer } from 'node:http';
import os from 'node:os';
import path from 'node:path';
import { performance } from 'node:perf_hooks';
import { fileURLToPath, pathToFileURL } from 'node:url';

const REPO_ROOT = path.resolve(path.dirname(fileURLToPath(import.meta.url)), '..');

export const REPORT_SCHEMA = 'aap-okr-recipe-real-baseline/1';
export const EXPECTED_RECIPE_COUNT = 15;
export const DEFAULT_ATTEMPTS = 10;
export const DEFAULT_TIMEOUT_MS = 30_000;
export const MAX_BATCH_STEPS = 20;

/* ------------------------------------------------------------------ *
 * 1. 本地 fixture（127.0.0.1，无外网、无第三方依赖）
 * ------------------------------------------------------------------ */

function htmlPage(title, body, script = '') {
  return [
    '<!doctype html>',
    '<html lang="zh-CN">',
    '<head>',
    '<meta charset="utf-8">',
    `<title>${title}</title>`,
    '<style>',
    'html,body{margin:0;padding:16px;font-family:system-ui,sans-serif;}',
    'button,input,select{font-size:16px;margin:4px 0;}',
    'div{margin:6px 0;}',
    '</style>',
    '</head>',
    '<body>',
    body,
    '<script>',
    script,
    '</script>',
    '</body>',
    '</html>',
    '',
  ].join('\n');
}

export function buildFixturePages() {
  return {
    '/search': htmlPage('检索', [
      '<h1>检索</h1>',
      '<label>关键词 <input id="q" type="search"></label>',
      '<button id="go" type="button">查询</button>',
      '<div id="result"></div>',
    ].join('\n'), [
      "document.getElementById('go').addEventListener('click', () => {",
      "  const q = document.getElementById('q').value;",
      "  document.getElementById('result').textContent = q ? '命中 3 条 · ' + q : '请输入关键词';",
      '});',
    ].join('\n')),

    '/login': htmlPage('登录', [
      '<h1>登录</h1>',
      '<input id="user" type="text" autocomplete="off">',
      '<input id="pass" type="password" autocomplete="off">',
      '<button id="submit" type="button">登录</button>',
      '<div id="welcome"></div>',
    ].join('\n'), [
      "document.getElementById('submit').addEventListener('click', () => {",
      "  const user = document.getElementById('user').value;",
      "  document.getElementById('welcome').textContent = user ? '欢迎 ' + user : '请输入账号';",
      '});',
    ].join('\n')),

    '/shipping': htmlPage('运费', [
      '<h1>运费</h1>',
      '<select id="carrier"><option value="standard">标准</option><option value="express">次日达</option></select>',
      '<button id="apply" type="button">计算</button>',
      '<div id="quote"></div>',
    ].join('\n'), [
      "document.getElementById('apply').addEventListener('click', () => {",
      "  const carrier = document.getElementById('carrier').value;",
      "  document.getElementById('quote').textContent = carrier === 'express' ? '报价 18 元 · 次日达' : '报价 9 元 · 标准';",
      '});',
    ].join('\n')),

    '/consent': htmlPage('授权', [
      '<h1>授权</h1>',
      '<label><input id="agree" type="checkbox"> 我已阅读</label>',
      '<button id="continue" type="button">继续</button>',
      '<div id="status"></div>',
    ].join('\n'), [
      "document.getElementById('continue').addEventListener('click', () => {",
      "  const agreed = document.getElementById('agree').checked;",
      "  document.getElementById('status').textContent = agreed ? '已确认' : '未确认';",
      '});',
    ].join('\n')),

    '/note': htmlPage('备注', [
      '<h1>备注</h1>',
      '<input id="note" type="text">',
      '<div id="echo"></div>',
    ].join('\n'), [
      "document.getElementById('note').addEventListener('keydown', event => {",
      "  if (event.key === 'Enter') {",
      "    document.getElementById('echo').textContent = '已保存 ' + event.target.value;",
      '  }',
      '});',
    ].join('\n')),

    '/menu': htmlPage('菜单', [
      '<h1>菜单</h1>',
      '<div id="menu" style="padding:12px;background:#eef;">菜单</div>',
      '<div id="submenu" hidden>子菜单 · 报表</div>',
    ].join('\n'), [
      "document.getElementById('menu').addEventListener('mouseover', () => {",
      "  document.getElementById('submenu').hidden = false;",
      '});',
    ].join('\n')),

    '/lazy': htmlPage('懒加载', [
      '<h1>懒加载</h1>',
      '<div style="height:2400px">占位内容</div>',
      '<div id="late"></div>',
    ].join('\n'), [
      'function reveal() {',
      "  const late = document.getElementById('late');",
      "  if (window.scrollY > 400 && !late.textContent) late.textContent = '懒加载完成 · 第 1 批';",
      '}',
      "window.addEventListener('scroll', reveal);",
    ].join('\n')),

    '/table': htmlPage('表格', [
      '<h1>表格</h1>',
      '<table><tbody>',
      '<tr><td>WH-A7</td><td>52</td></tr>',
      '<tr><td>WH-B2</td><td>17</td></tr>',
      '<tr><td>WH-C9</td><td>31</td></tr>',
      '</tbody></table>',
      '<div id="total">共 3 行</div>',
    ].join('\n')),

    '/order': htmlPage('订单', [
      '<h1>订单</h1>',
      '<div id="order-list">',
      '<div class="order" data-order-id="ORD-1001">订单 ORD-1001</div>',
      '<div class="order" data-order-id="ORD-1002">订单 ORD-1002</div>',
      '</div>',
      '<div id="order-status">已发货</div>',
    ].join('\n')),

    '/async': htmlPage('异步', [
      '<h1>异步</h1>',
      '<button id="load" type="button">加载</button>',
      '<div id="data">加载中</div>',
    ].join('\n'), [
      "document.getElementById('load').addEventListener('click', () => {",
      '  setTimeout(() => {',
      "    document.getElementById('data').textContent = '已加载 42 条';",
      '  }, 120);',
      '});',
    ].join('\n')),

    '/list': htmlPage('列表', [
      '<h1>列表</h1>',
      '<a id="detail" href="/detail">查看详情</a>',
    ].join('\n')),

    '/detail': htmlPage('详情', [
      '<h1 id="detail-title">详情 · 订单 ORD-1001</h1>',
    ].join('\n')),

    '/second': htmlPage('起点', [
      '<h1 id="start-title">第二页起点</h1>',
    ].join('\n')),

    '/second-target': htmlPage('第二页', [
      '<h1 id="target-title">第二页</h1>',
    ].join('\n')),

    '/tabs': htmlPage('标签页起点', [
      '<h1 id="tab-start">标签页起点</h1>',
    ].join('\n')),

    '/tab-target': htmlPage('新标签', [
      '<h1 id="tab-title">新标签页</h1>',
    ].join('\n')),

    '/danger': htmlPage('删除', [
      '<h1>删除</h1>',
      '<button id="delete" type="button">删除</button>',
      '<div id="result"></div>',
    ].join('\n'), [
      "document.getElementById('delete').addEventListener('click', () => {",
      "  const ok = window.confirm('确认删除？');",
      "  document.getElementById('result').textContent = ok ? '已删除 1 项' : '已取消';",
      '});',
    ].join('\n')),

    '/board': htmlPage('看板', [
      '<h1>看板</h1>',
      '<div id="card-a" draggable="true" style="padding:12px;background:#fee;">卡片 A</div>',
      '<div id="slot-b" style="padding:24px;border:2px dashed #999;">槽位 B</div>',
      '<div id="order"></div>',
    ].join('\n'), [
      "const card = document.getElementById('card-a');",
      "const slot = document.getElementById('slot-b');",
      "card.addEventListener('dragstart', event => {",
      "  try { event.dataTransfer.setData('text/plain', 'A'); } catch {}",
      '});',
      "slot.addEventListener('dragover', event => { event.preventDefault(); });",
      "slot.addEventListener('drop', event => {",
      '  event.preventDefault();',
      "  document.getElementById('order').textContent = 'A→B';",
      '});',
    ].join('\n')),

    '/reentry-form': htmlPage('重入表单', [
      '<h1>重入表单</h1>',
      '<input id="name" type="text">',
      '<button id="submit" type="button">提交</button>',
      '<div id="result"></div>',
      '<div id="submit-count">提交次数 0</div>',
    ].join('\n'), [
      'let submits = 0;',
      "document.getElementById('submit').addEventListener('click', () => {",
      '  submits += 1;',
      "  document.getElementById('result').textContent = '已提交 ' + document.getElementById('name').value;",
      "  document.getElementById('submit-count').textContent = '提交次数 ' + submits;",
      '});',
    ].join('\n')),
  };
}

export function hashFixturePages(pages) {
  const keys = Object.keys(pages || {}).sort();
  const canonical = keys.map(key => `${key}\n${pages[key]}`).join('\n----\n');
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/* ------------------------------------------------------------------ *
 * 2. 15 条配方（真实动作组合 + 断言）
 * ------------------------------------------------------------------ */

function urlPrefixAssertion(value) {
  return { type: 'url_prefix', value };
}

function stepTextAssertion(stepIndex, value) {
  return { type: 'step_text_includes', stepIndex, value };
}

export function buildRecipeDefinitions(origin) {
  const base = String(origin || '').replace(/\/+$/, '');
  return [
    {
      id: 'search-and-read',
      name: 'okr-real-search-and-read',
      description: '导航后填入关键词、点击查询并读取命中结果',
      startUrl: `${base}/search`,
      params: { query: 'ORD-42' },
      steps: [
        { op: 'fill', selector: '#q', value: '{{query}}' },
        { op: 'click', selector: '#go' },
        { op: 'read', selector: '#result', contains: '命中' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/search`),
        stepTextAssertion(2, '命中'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'login-two-fields',
      name: 'okr-real-login-two-fields',
      description: '双字段登录表单填写后提交并读取欢迎语',
      startUrl: `${base}/login`,
      params: {},
      steps: [
        { op: 'fill', selector: '#user', value: 'okr-operator' },
        { op: 'fill', selector: '#pass', value: 'okr-pass-01' },
        { op: 'click', selector: '#submit' },
        { op: 'read', selector: '#welcome', contains: '欢迎' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/login`),
        stepTextAssertion(3, '欢迎'),
        { type: 'min_steps', count: 4 },
      ],
    },
    {
      id: 'select-carrier-quote',
      name: 'okr-real-select-carrier-quote',
      description: '下拉选择承运方式后计算报价并读取结果',
      startUrl: `${base}/shipping`,
      params: {},
      steps: [
        { op: 'select', selector: '#carrier', value: 'express' },
        { op: 'click', selector: '#apply' },
        { op: 'read', selector: '#quote', contains: '次日达' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/shipping`),
        stepTextAssertion(2, '次日达'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'checkbox-consent',
      name: 'okr-real-checkbox-consent',
      description: '勾选授权复选框后继续并读取状态',
      startUrl: `${base}/consent`,
      params: {},
      steps: [
        { op: 'check', selector: '#agree', checked: true },
        { op: 'click', selector: '#continue' },
        { op: 'read', selector: '#status', contains: '已确认' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/consent`),
        stepTextAssertion(2, '已确认'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'press-enter-submit',
      name: 'okr-real-press-enter-submit',
      description: '输入备注后用 Enter 键提交并读取回显',
      startUrl: `${base}/note`,
      params: {},
      steps: [
        { op: 'fill', selector: '#note', value: '首试不回滚' },
        { op: 'press', selector: '#note', key: 'Enter' },
        { op: 'read', selector: '#echo', contains: '已保存' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/note`),
        stepTextAssertion(2, '已保存'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'hover-reveal-menu',
      name: 'okr-real-hover-reveal-menu',
      description: '悬停展开子菜单后等待元素出现并读取',
      startUrl: `${base}/menu`,
      params: {},
      steps: [
        { op: 'hover', selector: '#menu' },
        { op: 'wait', selector: '#submenu' },
        { op: 'read', selector: '#submenu', contains: '子菜单' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/menu`),
        stepTextAssertion(2, '子菜单'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'scroll-lazy-reveal',
      name: 'okr-real-scroll-lazy-reveal',
      description: '窗口滚动触发懒加载后等待并读取内容',
      startUrl: `${base}/lazy`,
      params: {},
      steps: [
        { op: 'scroll', deltaY: 1200 },
        { op: 'wait', selector: '#late' },
        { op: 'read', selector: '#late', contains: '懒加载' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/lazy`),
        stepTextAssertion(2, '懒加载'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'extract-table-rows',
      name: 'okr-real-extract-table-rows',
      description: '批量抽取表格行并读取汇总文本',
      startUrl: `${base}/table`,
      params: {},
      steps: [
        { op: 'extract', selector: 'table tbody tr', all: true },
        { op: 'read', selector: '#total', contains: '共 3 行' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/table`),
        { type: 'step_items_non_empty', stepIndex: 0 },
        { type: 'min_steps', count: 2 },
      ],
    },
    {
      id: 'extract-order-attr',
      name: 'okr-real-extract-order-attr',
      description: '按参数化选择器抽取订单属性并读取状态',
      startUrl: `${base}/order`,
      params: { orderId: 'ORD-1001' },
      steps: [
        { op: 'extract', selector: '[data-order-id="{{orderId}}"]', attr: 'data-order-id', all: true },
        { op: 'read', selector: '#order-status', contains: '已发货' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/order`),
        { type: 'step_items_non_empty', stepIndex: 0 },
        stepTextAssertion(1, '已发货'),
        { type: 'min_steps', count: 2 },
      ],
    },
    {
      id: 'async-load-wait-text',
      name: 'okr-real-async-load-wait-text',
      description: '点击触发异步加载后按文本等待并读取',
      startUrl: `${base}/async`,
      params: {},
      steps: [
        { op: 'click', selector: '#load' },
        { op: 'wait', text: '已加载' },
        { op: 'read', selector: '#data', contains: '已加载' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/async`),
        stepTextAssertion(2, '已加载'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'navigate-detail-page',
      name: 'okr-real-navigate-detail-page',
      description: '点击链接跨页导航后读取详情页标题',
      startUrl: `${base}/list`,
      params: {},
      steps: [
        { op: 'click', selector: '#detail', waitForNavigation: true },
        { op: 'read', selector: '#detail-title', contains: '详情' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/detail`),
        stepTextAssertion(1, '详情'),
        { type: 'min_steps', count: 2 },
      ],
    },
    {
      id: 'goto-second-page',
      name: 'okr-real-goto-second-page',
      description: '显式 goto 跨页导航后读取目标页标题',
      startUrl: `${base}/second`,
      params: {},
      steps: [
        { op: 'goto', url: `${base}/second-target`, waitUntil: 'domcontentloaded' },
        { op: 'read', selector: '#target-title', contains: '第二页' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/second-target`),
        stepTextAssertion(1, '第二页'),
        { type: 'min_steps', count: 2 },
      ],
    },
    {
      id: 'tab-open-and-list',
      name: 'okr-real-tab-open-and-list',
      description: '打开新标签页并列出标签后读取新页标题',
      startUrl: `${base}/tabs`,
      params: {},
      steps: [
        { op: 'tab', action: 'open', url: `${base}/tab-target` },
        { op: 'tab', action: 'list' },
        { op: 'read', selector: '#tab-title', contains: '新标签' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/tab-target`),
        stepTextAssertion(2, '新标签'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'dialog-confirm-delete',
      name: 'okr-real-dialog-confirm-delete',
      description: '预设确认对话框后点击删除并读取结果',
      startUrl: `${base}/danger`,
      params: {},
      steps: [
        { op: 'dialog', action: 'accept' },
        { op: 'click', selector: '#delete' },
        { op: 'read', selector: '#result', contains: '已删除' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/danger`),
        stepTextAssertion(2, '已删除'),
        { type: 'min_steps', count: 3 },
      ],
    },
    {
      id: 'drag-reorder',
      name: 'okr-real-drag-reorder',
      description: 'HTML5 拖拽卡片到目标槽位后读取顺序',
      startUrl: `${base}/board`,
      params: {},
      steps: [
        { op: 'drag', selector: '#card-a', targetSelector: '#slot-b' },
        { op: 'read', selector: '#order', contains: 'A→B' },
      ],
      assertions: [
        urlPrefixAssertion(`${base}/board`),
        stepTextAssertion(1, 'A→B'),
        { type: 'min_steps', count: 2 },
      ],
    },
  ];
}

export function buildReentryRecipe(origin) {
  const base = String(origin || '').replace(/\/+$/, '');
  return {
    id: 'reentry-interrupt-resume',
    name: 'okr-real-reentry-form',
    description: '中断后重入同一 live session 的提交表单（幂等校验）',
    startUrl: `${base}/reentry-form`,
    params: { name: 'OKR 重入' },
    steps: [
      { op: 'fill', selector: '#name', value: '{{name}}' },
      { op: 'click', selector: '#submit' },
      { op: 'read', selector: '#result', contains: '已提交' },
      { op: 'read', selector: '#submit-count', contains: '提交次数 1' },
    ],
    assertions: [
      urlPrefixAssertion(`${base}/reentry-form`),
      stepTextAssertion(3, '提交次数 1'),
      { type: 'min_steps', count: 4 },
    ],
  };
}

const SUPPORTED_OPS = new Set([
  'click', 'fill', 'select', 'read', 'check', 'press', 'hover', 'scroll', 'extract',
  'wait', 'goto', 'drag', 'upload', 'dialog', 'tab', 'eval_action', 'tap', 'swipe',
  'pointer_click', 'pointer_drag', 'pointer_wheel',
]);

export function validateRecipeSet(recipes, { expectedCount = EXPECTED_RECIPE_COUNT } = {}) {
  const errors = [];
  if (!Array.isArray(recipes)) return { ok: false, errors: ['recipes 必须是数组'] };
  if (recipes.length !== expectedCount) {
    errors.push(`配方数必须为 ${expectedCount}，实际 ${recipes.length}`);
  }
  const ids = new Set();
  const names = new Set();
  for (const [index, recipe] of recipes.entries()) {
    const label = `recipes[${index}]`;
    if (!recipe || typeof recipe !== 'object') {
      errors.push(`${label} 必须是对象`);
      continue;
    }
    if (typeof recipe.id !== 'string' || recipe.id.trim().length === 0) errors.push(`${label}.id 缺失`);
    else if (ids.has(recipe.id)) errors.push(`${label}.id 重复：${recipe.id}`);
    else ids.add(recipe.id);
    if (typeof recipe.name !== 'string' || !/^[a-zA-Z0-9][a-zA-Z0-9._-]{1,63}$/.test(recipe.name)) {
      errors.push(`${label}.name 非法：${String(recipe.name)}`);
    } else if (names.has(recipe.name)) {
      errors.push(`${label}.name 重复：${recipe.name}`);
    } else {
      names.add(recipe.name);
    }
    if (typeof recipe.description !== 'string' || recipe.description.trim().length === 0) {
      errors.push(`${label}.description 缺失`);
    }
    if (typeof recipe.startUrl !== 'string' || !/^http:\/\/127\.0\.0\.1:\d+\//.test(recipe.startUrl)) {
      errors.push(`${label}.startUrl 必须是 127.0.0.1 本地 fixture：${String(recipe.startUrl)}`);
    }
    if (!recipe.params || typeof recipe.params !== 'object' || Array.isArray(recipe.params)) {
      errors.push(`${label}.params 必须是对象`);
    }
    if (!Array.isArray(recipe.steps) || recipe.steps.length === 0) {
      errors.push(`${label}.steps 必须是非空数组`);
    } else if (recipe.steps.length > MAX_BATCH_STEPS) {
      errors.push(`${label}.steps 超过单事务上限 ${MAX_BATCH_STEPS}`);
    } else {
      for (const [stepIndex, step] of recipe.steps.entries()) {
        if (!step || typeof step !== 'object') {
          errors.push(`${label}.steps[${stepIndex}] 必须是对象`);
          continue;
        }
        if (!SUPPORTED_OPS.has(step.op)) errors.push(`${label}.steps[${stepIndex}].op 不支持：${String(step.op)}`);
      }
    }
    if (!Array.isArray(recipe.assertions) || recipe.assertions.length === 0) {
      errors.push(`${label}.assertions 必须是非空数组`);
    }
  }
  return { ok: errors.length === 0, errors };
}

export function hashRecipeSet(recipes) {
  const canonical = JSON.stringify((Array.isArray(recipes) ? recipes : []).map(recipe => ({
    id: recipe?.id ?? null,
    name: recipe?.name ?? null,
    startUrl: recipe?.startUrl ?? null,
    params: recipe?.params ?? null,
    steps: recipe?.steps ?? null,
    assertions: recipe?.assertions ?? null,
  })));
  return `sha256:${createHash('sha256').update(canonical, 'utf8').digest('hex')}`;
}

/* ------------------------------------------------------------------ *
 * 3. 分类 / 统计 / 校验（纯函数）
 * ------------------------------------------------------------------ */

export const FAILURE_REASONS = Object.freeze(['error', 'timeout', 'llm_fallback', 'drift', 'model_requests']);

export function classifyAttempt(record) {
  if (!record || typeof record !== 'object') {
    return { ok: false, reasons: ['error'], timedOut: false, llmFallback: false, drift: false, modelRequests: false };
  }
  const timedOut = record.timedOut === true;
  const llmFallback = record.llmFallback === true;
  const drift = record.drift === true;
  const modelRequests = Number(record.modelRequests) > 0;
  const reasons = [];
  if (record.ok !== true) reasons.push('error');
  if (timedOut) reasons.push('timeout');
  if (llmFallback) reasons.push('llm_fallback');
  if (drift) reasons.push('drift');
  if (modelRequests) reasons.push('model_requests');
  return { ok: reasons.length === 0, reasons, timedOut, llmFallback, drift, modelRequests };
}

export function percentile(values, p) {
  const list = (Array.isArray(values) ? values : [])
    .filter(value => Number.isFinite(value) && value >= 0)
    .sort((a, b) => a - b);
  if (list.length === 0) return null;
  const ratio = Number(p);
  if (!Number.isFinite(ratio) || ratio <= 0 || ratio > 100) return null;
  const index = Math.min(list.length - 1, Math.max(0, Math.ceil((ratio / 100) * list.length) - 1));
  return list[index];
}

export function summarizeAttempts(records) {
  const list = Array.isArray(records) ? records : [];
  const latencies = [];
  const successLatencies = [];
  let successes = 0;
  let failures = 0;
  let timeouts = 0;
  let llmFallbacks = 0;
  let drifts = 0;
  let invalidLatencies = 0;

  for (const record of list) {
    const verdict = classifyAttempt(record);
    if (verdict.ok) successes += 1;
    else failures += 1;
    if (verdict.timedOut) timeouts += 1;
    if (verdict.llmFallback) llmFallbacks += 1;
    if (verdict.drift) drifts += 1;
    const elapsed = Number(record?.elapsedMs);
    if (Number.isFinite(elapsed) && elapsed >= 0) {
      latencies.push(elapsed);
      if (verdict.ok) successLatencies.push(elapsed);
    } else {
      invalidLatencies += 1;
    }
  }

  const latencyOf = values => ({
    count: values.length,
    p50Ms: percentile(values, 50),
    p95Ms: percentile(values, 95),
    maxMs: values.length > 0 ? Math.max(...values) : null,
    meanMs: values.length > 0 ? Math.round(values.reduce((sum, value) => sum + value, 0) / values.length) : null,
  });

  return {
    attempts: list.length,
    successes,
    failures,
    timeouts,
    llmFallbacks,
    drifts,
    invalidLatencies,
    successRate: list.length > 0 ? Number((successes / list.length).toFixed(6)) : null,
    latency: latencyOf(latencies),
    latencySuccessful: latencyOf(successLatencies),
  };
}

export function summarizePerRecipe(records) {
  const grouped = new Map();
  for (const record of Array.isArray(records) ? records : []) {
    const key = String(record?.recipeId ?? 'unknown');
    if (!grouped.has(key)) grouped.set(key, []);
    grouped.get(key).push(record);
  }
  return [...grouped.entries()].map(([recipeId, items]) => {
    const summary = summarizeAttempts(items);
    return {
      recipeId,
      ...summary,
      // n=10 + 最近秩时 ceil(0.95×10)−1 = 9，P95 恒等于该配方 max，必须显式披露避免被当作独立分位数
      p95EqualsMax: summary.latency.p95Ms !== null && summary.latency.p95Ms === summary.latency.maxMs,
    };
  });
}

export function validateRunReport(report, { expectedAttempts = EXPECTED_RECIPE_COUNT * DEFAULT_ATTEMPTS } = {}) {
  const errors = [];
  if (!report || typeof report !== 'object') return { ok: false, errors: ['report 必须是对象'] };
  if (report.schema !== REPORT_SCHEMA) errors.push(`schema 必须为 ${REPORT_SCHEMA}`);
  const attempts = Array.isArray(report.attempts) ? report.attempts : null;
  if (!attempts) errors.push('attempts 缺失');
  if (!report.summary || typeof report.summary !== 'object') errors.push('summary 缺失');
  if (report.config?.expectedAttempts !== expectedAttempts) {
    errors.push(`expectedAttempts 必须为 ${expectedAttempts}，实际 ${String(report.config?.expectedAttempts)}`);
  }
  if (attempts) {
    if (attempts.length !== expectedAttempts) errors.push(`分母必须为 ${expectedAttempts}，实际 ${attempts.length}`);
    if (report.summary && report.summary.attempts !== attempts.length) {
      errors.push(`summary.attempts(${String(report.summary.attempts)}) 与 attempts 长度(${attempts.length}) 不一致`);
    }
    if (report.summary && report.summary.successes + report.summary.failures !== attempts.length) {
      errors.push('successes + failures 必须等于分母');
    }
    for (const [index, record] of attempts.entries()) {
      if (!Number.isFinite(Number(record?.elapsedMs)) || Number(record.elapsedMs) < 0) {
        errors.push(`attempts[${index}].elapsedMs 非法`);
      }
      // 逐次时间戳为增量字段：出现任一端即要求两端齐备且 finishedAt >= startedAt（历史证据无该字段仍可通过）
      if (record?.startedAt !== undefined || record?.finishedAt !== undefined) {
        const startMs = Date.parse(String(record?.startedAt ?? ''));
        const finishMs = Date.parse(String(record?.finishedAt ?? ''));
        if (!Number.isFinite(startMs) || !Number.isFinite(finishMs) || finishMs < startMs) {
          errors.push(`attempts[${index}] 逐次时间戳非法（需同时具备 startedAt/finishedAt 且 finishedAt >= startedAt）`);
        }
      }
    }
  }
  if (!report.environment?.recipeSetHash || !report.environment?.fixtureHash) errors.push('缺少配方集或 fixture 指纹');
  if (!report.environment?.nodeVersion || !report.environment?.chromeVersion) errors.push('缺少 Node/Chrome 版本');
  if (report.config?.fallbackToL2 !== false) errors.push('fallbackToL2 必须为 false（零模型口径）');
  if (report.zeroModel !== undefined && !Number.isFinite(Number(report.zeroModel?.modelRequestsTotal))) {
    errors.push('zeroModel.modelRequestsTotal 必须是实测数值（结构性为零时保留字段并附原因说明）');
  }
  if (!report.reentry || typeof report.reentry !== 'object') errors.push('缺少重入场景证据');
  if (!report.cleanup || report.cleanup.residualProfiles !== 0) errors.push('临时 profile 残留必须为 0');
  return { ok: errors.length === 0, errors };
}

export function parseArgs(argv) {
  const options = {
    json: false,
    selfTest: false,
    out: '',
    attempts: DEFAULT_ATTEMPTS,
    timeoutMs: DEFAULT_TIMEOUT_MS,
    chrome: '',
  };
  const args = Array.isArray(argv) ? argv : [];
  for (let index = 0; index < args.length; index += 1) {
    const arg = args[index];
    if (arg === '--json') options.json = true;
    else if (arg === '--self-test') options.selfTest = true;
    else if (arg === '--out') options.out = String(args[++index] ?? '');
    else if (arg === '--chrome') options.chrome = String(args[++index] ?? '');
    else if (arg === '--attempts') options.attempts = Number(args[++index]);
    else if (arg === '--timeout-ms') options.timeoutMs = Number(args[++index]);
    else throw new Error(`未知参数：${arg}`);
  }
  if (!Number.isInteger(options.attempts) || options.attempts < 1 || options.attempts > 100) {
    throw new Error('--attempts 必须是 1..100 的整数');
  }
  if (!Number.isInteger(options.timeoutMs) || options.timeoutMs < 1000 || options.timeoutMs > 120_000) {
    throw new Error('--timeout-ms 必须是 1000..120000 的整数');
  }
  if (options.out && !options.out.trim()) throw new Error('--out 不能为空');
  return options;
}

/* ------------------------------------------------------------------ *
 * 4. 自检（纯函数，零第三方依赖）
 * ------------------------------------------------------------------ */

export function runSelfTest() {
  const failures = [];
  const check = (name, fn) => {
    try {
      const result = fn();
      if (result !== true) failures.push(`${name}: ${String(result)}`);
    } catch (error) {
      failures.push(`${name}: ${error?.message ?? String(error)}`);
    }
  };

  const origin = 'http://127.0.0.1:45678';
  const recipes = buildRecipeDefinitions(origin);

  check('配方集恰好 15 条且通过校验', () => {
    const verdict = validateRecipeSet(recipes);
    return verdict.ok === true || verdict.errors.join('; ');
  });
  check('配方 id 唯一', () => new Set(recipes.map(recipe => recipe.id)).size === EXPECTED_RECIPE_COUNT || '存在重复 id');
  check('配方覆盖 navigate/click/fill/extract/tab/wait/scroll', () => {
    const ops = new Set(recipes.flatMap(recipe => recipe.steps.map(step => step.op)));
    for (const op of ['click', 'fill', 'extract', 'tab', 'wait', 'scroll']) {
      if (!ops.has(op)) return `缺少动作 ${op}`;
    }
    if (!recipes.some(recipe => recipe.steps.some(step => step.op === 'goto'))) return '缺少 goto';
    return true;
  });
  check('配方集指纹稳定', () => hashRecipeSet(recipes) === hashRecipeSet(buildRecipeDefinitions(origin)) || '指纹不稳定');
  check('fixture 指纹稳定且非空', () => {
    const hash = hashFixturePages(buildFixturePages());
    return hash === hashFixturePages(buildFixturePages()) && hash.startsWith('sha256:') || '指纹异常';
  });
  check('校验拒绝数量不符', () => validateRecipeSet(recipes.slice(0, 14)).ok === false || '未拒绝');
  check('校验拒绝外网 startUrl', () => {
    const mutated = recipes.map((recipe, index) => (index === 0 ? { ...recipe, startUrl: 'https://example.com/x' } : recipe));
    return validateRecipeSet(mutated).ok === false || '未拒绝';
  });
  check('校验拒绝未知 op', () => {
    const mutated = recipes.map((recipe, index) => (index === 0
      ? { ...recipe, steps: [{ op: 'teleport', selector: '#x' }] }
      : recipe));
    return validateRecipeSet(mutated).ok === false || '未拒绝';
  });

  check('成功尝试判定为成功', () => {
    const verdict = classifyAttempt({ ok: true, elapsedMs: 100 });
    return verdict.ok === true && verdict.reasons.length === 0 || '误判';
  });
  check('失败/超时/LLM 回退/漂移/模型调用全部计失败', () => {
    const cases = [
      { ok: false, elapsedMs: 10 },
      { ok: true, elapsedMs: 10, timedOut: true },
      { ok: true, elapsedMs: 10, llmFallback: true },
      { ok: true, elapsedMs: 10, drift: true },
      { ok: true, elapsedMs: 10, modelRequests: 2 },
    ];
    return cases.every(record => classifyAttempt(record).ok === false) || '存在漏判';
  });
  check('非法记录计失败', () => classifyAttempt(null).ok === false || '未拒绝');

  check('百分位采用最近秩', () => percentile([1, 2, 3, 4, 5], 50) === 3 || 'P50 口径错误');
  check('P95 取最近秩上界', () => percentile([1, 2, 3, 4, 5, 6, 7, 8, 9, 10], 95) === 10 || 'P95 口径错误');
  check('空样本返回 null', () => percentile([], 95) === null || '空样本未返回 null');
  check('非法百分位返回 null', () => percentile([1, 2], 0) === null && percentile([1, 2], 101) === null || '非法百分位未拒绝');

  check('分母不因失败收缩', () => {
    const summary = summarizeAttempts([
      { ok: true, elapsedMs: 100 },
      { ok: false, elapsedMs: 200, timedOut: true },
      { ok: true, elapsedMs: 300, drift: true },
    ]);
    return summary.attempts === 3 && summary.successes === 1 && summary.failures === 2
      && summary.timeouts === 1 && summary.drifts === 1 || JSON.stringify(summary);
  });
  check('失败耗时保留在延迟样本中', () => {
    const summary = summarizeAttempts([{ ok: false, elapsedMs: 900 }, { ok: true, elapsedMs: 100 }]);
    return summary.latency.count === 2 && summary.latency.maxMs === 900
      && summary.latencySuccessful.count === 1 && summary.latencySuccessful.maxMs === 100 || JSON.stringify(summary);
  });
  check('缺失耗时计入非法样本', () => {
    const summary = summarizeAttempts([{ ok: true }]);
    return summary.invalidLatencies === 1 && summary.latency.count === 0 || JSON.stringify(summary);
  });
  check('按配方分组统计', () => {
    const grouped = summarizePerRecipe([
      { recipeId: 'a', ok: true, elapsedMs: 10 },
      { recipeId: 'a', ok: false, elapsedMs: 20 },
      { recipeId: 'b', ok: true, elapsedMs: 30 },
    ]);
    return grouped.length === 2 && grouped[0].attempts === 2 && grouped[1].attempts === 1 || JSON.stringify(grouped);
  });

  check('报告校验拒绝分母收缩', () => {
    const report = buildSyntheticReport({ attempts: 149 });
    return validateRunReport(report).ok === false || '未拒绝';
  });
  check('报告校验拒绝残留 profile', () => {
    const report = buildSyntheticReport({ residualProfiles: 1 });
    return validateRunReport(report).ok === false || '未拒绝';
  });
  check('报告校验通过完整报告', () => {
    const report = buildSyntheticReport({});
    const verdict = validateRunReport(report);
    return verdict.ok === true || verdict.errors.join('; ');
  });

  check('参数解析默认值', () => {
    const options = parseArgs([]);
    return options.attempts === DEFAULT_ATTEMPTS && options.timeoutMs === DEFAULT_TIMEOUT_MS
      && options.json === false && options.selfTest === false || JSON.stringify(options);
  });
  check('参数解析拒绝非法 attempts', () => {
    try {
      parseArgs(['--attempts', '0']);
      return '未拒绝';
    } catch {
      return true;
    }
  });
  check('参数解析拒绝未知参数', () => {
    try {
      parseArgs(['--nope']);
      return '未拒绝';
    } catch {
      return true;
    }
  });

  return { ok: failures.length === 0, failures };
}

function buildSyntheticReport({ attempts = EXPECTED_RECIPE_COUNT * DEFAULT_ATTEMPTS, residualProfiles = 0 } = {}) {
  const origin = 'http://127.0.0.1:45678';
  const recipes = buildRecipeDefinitions(origin);
  const records = Array.from({ length: attempts }, (_, index) => ({
    recipeId: recipes[index % recipes.length].id,
    attempt: Math.floor(index / recipes.length) + 1,
    ok: true,
    elapsedMs: 100 + index,
  }));
  return {
    schema: REPORT_SCHEMA,
    environment: { recipeSetHash: hashRecipeSet(recipes), fixtureHash: hashFixturePages(buildFixturePages()), nodeVersion: 'v24.19.0', chromeVersion: '158.0.0.0' },
    config: { expectedAttempts: EXPECTED_RECIPE_COUNT * DEFAULT_ATTEMPTS, fallbackToL2: false },
    attempts: records,
    summary: summarizeAttempts(records),
    reentry: { covered: true },
    cleanup: { residualProfiles },
  };
}

/* ------------------------------------------------------------------ *
 * 5. 真实回放（动态加载第三方依赖；缺依赖 fail-closed）
 * ------------------------------------------------------------------ */

function readGitValue(args) {
  try {
    return execFileSync('git', args, { cwd: REPO_ROOT, encoding: 'utf8', windowsHide: true }).trim();
  } catch {
    return '';
  }
}

async function loadRuntime() {
  const browserTaskDir = path.join(REPO_ROOT, 'mcp', 'browser_task');
  const moduleUrl = file => pathToFileURL(file).href;
  const batch = await import(moduleUrl(path.join(browserTaskDir, 'browser-batch.mjs')));
  const playwright = await import(moduleUrl(path.join(browserTaskDir, 'node_modules', 'playwright-core', 'index.mjs')));
  const hub = await import(moduleUrl(path.join(REPO_ROOT, 'mcp', 'hub.mjs')));
  const kernel = await import(moduleUrl(path.join(REPO_ROOT, 'mcp', 'shared', 'state-kernel.mjs')));
  const platform = await import(moduleUrl(path.join(browserTaskDir, 'platform.mjs')));
  return {
    runBrowserBatch: batch.runBrowserBatch,
    chromium: playwright.chromium,
    createAapHub: hub.createAapHub,
    openStateKernel: kernel.openStateKernel,
    resolveDefaultChrome: platform.resolveDefaultChrome,
  };
}

async function startFixtureServer(pages) {
  const server = createServer((req, res) => {
    let pathname = '/';
    try {
      pathname = new URL(req.url || '/', 'http://127.0.0.1').pathname;
    } catch {
      pathname = '/';
    }
    const html = pages[pathname];
    if (!html) {
      res.writeHead(404, { 'content-type': 'text/plain; charset=utf-8' });
      res.end('not found');
      return;
    }
    res.writeHead(200, { 'content-type': 'text/html; charset=utf-8', 'cache-control': 'no-store' });
    res.end(html);
  });
  server.listen(0, '127.0.0.1');
  await once(server, 'listening');
  const address = server.address();
  return {
    origin: `http://127.0.0.1:${address.port}`,
    async close() {
      server.closeAllConnections?.();
      await new Promise(resolve => server.close(() => resolve()));
    },
  };
}

function codedError(code, message) {
  return Object.assign(new Error(message), { code });
}

function okResponse(payload) {
  return {
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function errorResponse(payload) {
  return {
    isError: true,
    structuredContent: payload,
    content: [{ type: 'text', text: JSON.stringify(payload) }],
  };
}

function createIsolatedDownstream({ runtime, fixtureOrigin, tempRoot, timeoutMs, stats }) {
  const sessions = new Map();
  let sessionSeq = 0;
  let tabSeq = 1;

  async function openSession() {
    sessionSeq += 1;
    const profileDir = path.join(tempRoot, `chrome-profile-${String(sessionSeq).padStart(3, '0')}`);
    const context = await runtime.chromium.launchPersistentContext(profileDir, {
      executablePath: stats.chromePath,
      headless: true,
      args: [
        '--headless=new',
        '--disable-gpu',
        '--no-first-run',
        '--no-default-browser-check',
        '--disable-extensions',
        '--disable-background-networking',
        '--disable-component-update',
        '--disable-sync',
        '--disable-dev-shm-usage',
      ],
      viewport: { width: 1280, height: 800 },
      serviceWorkers: 'block',
      acceptDownloads: false,
    });
    await context.route('**/*', route => {
      const url = route.request().url();
      if (url.startsWith(fixtureOrigin) || url.startsWith('data:') || url.startsWith('about:')) {
        route.continue().catch(() => {});
        return;
      }
      stats.blockedExternalRequests += 1;
      route.abort().catch(() => {});
    });
    const session = {
      id: `okr-real-session-${sessionSeq}`,
      profileDir,
      context,
      tabs: new Map(),
      activeTabId: 0,
      nextDialog: null,
    };
    sessions.set(session.id, session);
    stats.profilesCreated += 1;
    const first = await registerTab(session);
    session.userAgent = await first.page.evaluate(() => navigator.userAgent).catch(() => '');
    return session;
  }

  async function registerTab(session) {
    const existing = session.tabs.size === 0 ? session.context.pages()[0] : null;
    const page = existing ?? await session.context.newPage();
    const cdp = await session.context.newCDPSession(page);
    const tabId = tabSeq++;
    page.on('dialog', async dialog => {
      const pending = session.nextDialog;
      session.nextDialog = null;
      try {
        if (pending?.action === 'accept') {
          await (dialog.type() === 'prompt' ? dialog.accept(pending.promptText ?? '') : dialog.accept());
        } else {
          await dialog.dismiss();
        }
      } catch {
        // 对话框已被页面或 Playwright 关闭
      }
    });
    session.tabs.set(tabId, { page, cdp });
    session.activeTabId = tabId;
    return { tabId, page };
  }

  async function closeSession(session) {
    if (!session || session.closed) return;
    session.closed = true;
    sessions.delete(session.id);
    try {
      await session.context.close();
    } catch {
      // 进程已退出
    }
    stats.sessionsClosed += 1;
    await rm(session.profileDir, { recursive: true, force: true }).catch(() => {});
    if (!existsSync(session.profileDir)) stats.profilesRemoved += 1;
  }

  function pageProxy(session) {
    const active = () => {
      const tab = session.tabs.get(session.activeTabId);
      if (!tab) throw codedError('BATCH_TAB_UNSUPPORTED', 'Active tab is unavailable.');
      return tab;
    };
    return {
      url: () => active().page.url(),
      goto: (url, options) => active().page.goto(url, options),
      evaluate: (fn, arg) => active().page.evaluate(fn, arg),
      sendCDP: (method, params) => active().cdp.send(method, params),
    };
  }

  function sessionApi(session) {
    return {
      async setNextDialog({ action, promptText } = {}) {
        session.nextDialog = { action: action === 'accept' ? 'accept' : 'dismiss', promptText };
        return { nextDialog: { action: session.nextDialog.action } };
      },
      async listTabs() {
        const tabs = [];
        for (const [tabId, tab] of session.tabs.entries()) {
          tabs.push({ tabId, url: tab.page.url(), title: await tab.page.title().catch(() => '') });
        }
        return { tabs };
      },
      async openTab(url) {
        const { tabId, page } = await registerTab(session);
        await page.goto(url, { waitUntil: 'domcontentloaded' });
        return { tabId, url: page.url() };
      },
      async switchTab(tabId) {
        const tab = session.tabs.get(tabId);
        if (!tab) throw codedError('BATCH_TAB_UNSUPPORTED', `Unknown tabId ${tabId}.`);
        await tab.page.bringToFront();
        session.activeTabId = tabId;
        return { tabId, url: tab.page.url() };
      },
    };
  }

  async function callDownstream(kind, toolName, args = {}, ctx = {}) {
    if (kind !== 'browser' || toolName !== 'browser_batch') {
      stats.llmFallbackCalls += 1;
      stats.blockedL2Calls += 1;
      return errorResponse({
        ok: false,
        code: 'ZERO_MODEL_L2_BLOCKED',
        message: `零模型基线拒绝下游 ${kind}/${toolName}（需 L2/LLM）。`,
        effect: 'not_dispatched',
        completedSteps: 0,
        tabCleanup: { status: 'not_applicable' },
        modelRequests: stats.modelRequests,
        modelRequestsSource: 'blocked-before-dispatch（未发生模型调用）',
      });
    }

    const signal = AbortSignal.any([
      ctx.signal ?? new AbortController().signal,
      AbortSignal.timeout(timeoutMs),
    ]);
    const started = performance.now();
    let session = null;
    let gotoMs = 0;
    let batchMs = 0;
    const stepReceipts = [];

    try {
      if (typeof args.sessionId === 'string' && args.sessionId) {
        session = sessions.get(args.sessionId);
        if (!session) throw codedError('BATCH_SESSION_NOT_FOUND', `Unknown sessionId ${args.sessionId}.`);
      } else {
        session = await openSession();
      }

      const page = pageProxy(session);
      if (args.startUrl) {
        if (page.url() !== args.startUrl) {
          const gotoStarted = performance.now();
          await page.goto(args.startUrl, { waitUntil: 'domcontentloaded' });
          gotoMs = Math.round(performance.now() - gotoStarted);
        }
      } else if (!args.sessionId) {
        throw codedError('BATCH_STEPS_INVALID', 'browser_batch requires startUrl or an active sessionId.');
      }

      const batchStarted = performance.now();
      const result = await runtime.runBrowserBatch(
        page,
        args.steps,
        args.startUrl || page.url(),
        signal,
        {
          session: sessionApi(session),
          onStep: async event => {
            stepReceipts.push({ stepIndex: event?.stepIndex ?? null, op: event?.step?.op ?? null, ok: event?.ok !== false });
            await stats.onStep?.(event);
          },
        },
      );
      batchMs = Math.round(performance.now() - batchStarted);

      const keepSession = Boolean(args.keepSession);
      const payload = {
        ok: true,
        provider: 'isolated-headless-chrome',
        ...result,
        completedSteps: Array.isArray(result?.steps) ? result.steps.length : stepReceipts.length,
        elapsedMs: Math.round(performance.now() - started),
        timings: { gotoMs, batchMs, tabCleanupMs: 0 },
        tabCleanup: { status: keepSession ? 'kept_alive' : 'closed' },
        modelRequests: stats.modelRequests,
        userAgent: session.userAgent ?? '',
        ...(keepSession ? { sessionId: session.id, sessionHealth: 'ready' } : {}),
      };
      if (!keepSession) await closeSession(session);
      return okResponse(payload);
    } catch (error) {
      const aborted = signal.aborted;
      const code = error?.code || (aborted ? 'BATCH_TIMEOUT_OR_CANCELLED' : 'BATCH_STEP_FAILED');
      const keepSession = Boolean(args.keepSession) && error?.dispatchUncertain !== true;
      const payload = {
        ok: false,
        code,
        message: String(error?.message ?? error).slice(0, 600),
        effect: error?.batch?.effect ?? (error?.dispatchUncertain ? 'unknown' : 'not_dispatched'),
        completedSteps: error?.batch?.completedSteps ?? 0,
        ...(error?.batch?.failedStep ? { failedStep: error.batch.failedStep } : {}),
        ...(error?.dispatchUncertain ? { dispatchUncertain: true } : {}),
        ...(aborted ? { aborted: true } : {}),
        tabCleanup: { status: keepSession ? 'kept_alive' : 'closed' },
        modelRequests: stats.modelRequests,
        ...(keepSession && session ? { sessionId: session.id, sessionHealth: 'degraded' } : {}),
      };
      if (session && !keepSession) await closeSession(session);
      return errorResponse(payload);
    }
  }

  async function closeAll() {
    for (const session of [...sessions.values()]) {
      await closeSession(session);
    }
  }

  return { callDownstream, closeAll };
}

function parseStructured(response) {
  const sc = response?.structuredContent;
  if (sc && typeof sc === 'object') return sc;
  const text = response?.content?.find?.(item => item?.type === 'text')?.text;
  if (!text) return null;
  try {
    return JSON.parse(text);
  } catch {
    return null;
  }
}

async function describeDependencySource() {
  const depsPath = path.join(REPO_ROOT, 'mcp', 'browser_task', 'node_modules');
  const source = {
    path: 'mcp/browser_task/node_modules',
    present: existsSync(depsPath),
    isSymbolicLink: false,
    linkTarget: '',
    note: '缺失时脚本 fail-closed（退出码 2，不联网安装）；若为指向兄弟工作树的临时 junction，linkTarget 记录来源，跑完须移除',
  };
  try {
    const stat = await lstat(depsPath);
    source.isSymbolicLink = stat.isSymbolicLink();
    if (source.isSymbolicLink) source.linkTarget = String(await readlink(depsPath));
  } catch {
    // 目录不存在：保持 present=false
  }
  return source;
}

async function runRealBaseline(options) {
  const startedAt = new Date().toISOString();
  const dependencySource = await describeDependencySource();
  const runtime = await loadRuntime();
  const chromePath = options.chrome || process.env.AAP_OKR_CHROME || runtime.resolveDefaultChrome();
  if (!chromePath || !existsSync(chromePath)) {
    throw codedError('CHROME_NOT_FOUND', `找不到可用的 Chrome 可执行文件：${String(chromePath)}`);
  }

  const pages = buildFixturePages();
  const tempRoot = await mkdtemp(path.join(os.tmpdir(), 'aap-okr-real-'));
  const stats = {
    chromePath,
    blockedExternalRequests: 0,
    profilesCreated: 0,
    profilesRemoved: 0,
    sessionsClosed: 0,
    llmFallbackCalls: 0,
    blockedL2Calls: 0,
    modelRequests: 0,
    onStep: null,
  };

  let fixture = null;
  let kernel = null;
  let hub = null;
  let downstream = null;
  let chromeVersion = '';
  let userAgent = '';
  const attempts = [];
  const perAttemptErrors = [];

  try {
    fixture = await startFixtureServer(pages);
    const recipes = buildRecipeDefinitions(fixture.origin);
    const recipeVerdict = validateRecipeSet(recipes);
    if (!recipeVerdict.ok) throw codedError('RECIPE_SET_INVALID', recipeVerdict.errors.join('; '));
    const reentryRecipe = buildReentryRecipe(fixture.origin);

    const env = {
      ...process.env,
      AAP_DATA_DIR: path.join(tempRoot, 'aap-data'),
      AAP_STATE_DB_PATH: path.join(tempRoot, 'aap-data', 'aap.db'),
    };
    await mkdir(env.AAP_DATA_DIR, { recursive: true });
    kernel = runtime.openStateKernel({ env });
    for (const recipe of [...recipes, reentryRecipe]) {
      kernel.saveRecipe({
        name: recipe.name,
        domain: 'browser',
        description: recipe.description,
        steps: recipe.steps,
        assertions: recipe.assertions,
        paramsSchema: {},
      });
    }

    downstream = createIsolatedDownstream({
      runtime,
      fixtureOrigin: fixture.origin,
      tempRoot,
      timeoutMs: options.timeoutMs,
      stats,
    });
    hub = runtime.createAapHub({ kernel, callDownstream: downstream.callDownstream, env });

    // 探测 Chrome 版本与 headless UA（真实启动一次隔离 profile）
    const probe = await downstream.callDownstream('browser', 'browser_batch', {
      startUrl: `${fixture.origin}/search`,
      steps: [{ op: 'read', selector: 'h1', contains: '检索' }],
    });
    const probePayload = parseStructured(probe);
    if (!probePayload?.ok) {
      throw codedError('CHROME_PROBE_FAILED', `隔离 headless 探测失败：${JSON.stringify(probePayload).slice(0, 400)}`);
    }
    userAgent = String(probePayload.userAgent ?? '');
    chromeVersion = (userAgent.match(/Chrome\/([\d.]+)/) || [])[1] ?? '';
    try {
      const versionBrowser = await runtime.chromium.launch({
        executablePath: chromePath,
        headless: true,
        args: ['--headless=new', '--disable-gpu', '--no-first-run'],
      });
      chromeVersion = versionBrowser.version() || chromeVersion;
      await versionBrowser.close();
    } catch {
      // 保留 UA 派生版本（Chrome UA 精简后仅剩主版本）
    }

    for (const recipe of recipes) {
      for (let attempt = 1; attempt <= options.attempts; attempt += 1) {
        const record = await runSingleAttempt({
          hub,
          recipe,
          attempt,
          timeoutMs: options.timeoutMs,
          stats,
        });
        attempts.push(record);
        if (!record.ok) perAttemptErrors.push(`${recipe.id}#${attempt}:${record.errorCode}`);
      }
    }

    const reentry = await runReentryScenario({
      hub,
      recipe: reentryRecipe,
      timeoutMs: options.timeoutMs,
      stats,
      kernel,
    });

    const summary = summarizeAttempts(attempts);
    const report = {
      schema: REPORT_SCHEMA,
      generatedAt: new Date().toISOString(),
      startedAt,
      finishedAt: new Date().toISOString(),
      command: `node scripts/okr-recipe-real-baseline.mjs ${process.argv.slice(2).join(' ')}`.trim(),
      environment: {
        nodeVersion: process.version,
        platform: `${process.platform}-${process.arch}`,
        gitCommit: readGitValue(['rev-parse', 'HEAD']),
        gitBranch: readGitValue(['rev-parse', '--abbrev-ref', 'HEAD']),
        chromePath,
        chromeVersion,
        headlessUserAgent: userAgent,
        playwrightCore: readInstalledVersion('playwright-core'),
        recipeSetHash: hashRecipeSet(recipes),
        fixtureHash: hashFixturePages(pages),
        fixtureOrigin: fixture.origin,
        blockedExternalRequests: stats.blockedExternalRequests,
        isolatedProfilePerAttempt: true,
        dependencySource,
      },
      config: {
        recipes: recipes.length,
        attemptsPerRecipe: options.attempts,
        expectedAttempts: recipes.length * options.attempts,
        timeoutMs: options.timeoutMs,
        fallbackToL2: false,
        zeroModel: true,
        executionPath: 'hub:browser_task → recipe fast path → browser_batch → runBrowserBatch → isolated headless Chrome',
      },
      recipes: recipes.map(recipe => ({
        id: recipe.id,
        name: recipe.name,
        description: recipe.description,
        startUrl: recipe.startUrl,
        params: recipe.params,
        ops: recipe.steps.map(step => step.op),
        steps: recipe.steps,
        assertions: recipe.assertions,
      })),
      attempts,
      perRecipe: summarizePerRecipe(attempts),
      statistics: {
        percentileMethod: 'nearest-rank: index = ceil(p/100 × n) − 1',
        perRecipeP95Note: '每条配方 n=10 时最近秩 P95 恒等于该配方 max（ceil(0.95×10)−1=9），不构成独立分位数；perRecipe[].p95EqualsMax 如实标记',
        latencyScope: 'L0 为每次尝试端到端耗时（含独立 Chrome 进程启动与页面加载）',
      },
      zeroModel: {
        modelRequestsTotal: stats.modelRequests,
        blockedL2Calls: stats.blockedL2Calls,
        llmFallbackCalls: stats.llmFallbackCalls,
        measurement: '每次 attempt 对 stats.modelRequests / stats.blockedL2Calls 取前后差值，写入 attempts[].modelRequests / attempts[].blockedL2Calls',
        reason: '结构性为零：适配器拒绝任何非 browser/browser_batch 下游调用（计入 blockedL2Calls），browser_batch 执行链（runBrowserBatch）不含模型调用，且 advanced.fallbackToL2=false 使 Hub 不进入 L2；modelRequests 恒为 0 属结构保证，非静默常量',
      },
      summary: {
        ...summary,
        r0: summary.successRate,
        l0: { p50Ms: summary.latency.p50Ms, p95Ms: summary.latency.p95Ms, maxMs: summary.latency.maxMs },
      },
      reentry,
      cleanup: {
        sessionsClosed: 0,
        profilesCreated: 0,
        profilesRemoved: 0,
        residualProfiles: 0,
        tempRootRemoved: false,
      },
      failures: perAttemptErrors,
    };

    await downstream.closeAll();
    await hub.close?.().catch?.(() => {});
    hub = null;
    kernel = null;
    await fixture.close();
    fixture = null;
    await rm(tempRoot, { recursive: true, force: true });
    report.cleanup = {
      sessionsClosed: stats.sessionsClosed,
      profilesCreated: stats.profilesCreated,
      profilesRemoved: stats.profilesRemoved,
      residualProfiles: stats.profilesCreated - stats.profilesRemoved,
      tempRootRemoved: !existsSync(tempRoot),
    };

    const validation = validateRunReport(report, { expectedAttempts: recipes.length * options.attempts });
    report.validation = validation;
    return report;
  } finally {
    await downstream?.closeAll().catch(() => {});
    await hub?.close?.().catch?.(() => {});
    await fixture?.close().catch(() => {});
    if (existsSync(tempRoot)) await rm(tempRoot, { recursive: true, force: true }).catch(() => {});
  }
}

function readInstalledVersion(packageName) {
  try {
    const pkgPath = path.join(REPO_ROOT, 'mcp', 'browser_task', 'node_modules', packageName, 'package.json');
    return JSON.parse(readFileSync(pkgPath, 'utf8')).version ?? '';
  } catch {
    return '';
  }
}

async function runSingleAttempt({ hub, recipe, attempt, timeoutMs, stats }) {
  const started = performance.now();
  const startedAt = new Date().toISOString();
  const modelRequestsBefore = Number(stats?.modelRequests ?? 0);
  const blockedL2Before = Number(stats?.blockedL2Calls ?? 0);
  let response = null;
  let callError = null;
  let timedOut = false;
  const controller = new AbortController();
  const timer = setTimeout(() => {
    timedOut = true;
    controller.abort(new Error('attempt-timeout'));
  }, timeoutMs);

  try {
    response = await hub.callTool('browser_task', {
      goal: `OKR 真实回放 ${recipe.id} #${attempt}`,
      startUrl: recipe.startUrl,
      advanced: {
        recipe: recipe.name,
        ...(Object.keys(recipe.params || {}).length > 0 ? { recipeParams: recipe.params } : {}),
        fallbackToL2: false,
        timeoutMs,
      },
    }, { signal: controller.signal });
  } catch (error) {
    callError = error;
  } finally {
    clearTimeout(timer);
  }

  const elapsedMs = Math.round(performance.now() - started);
  const finishedAt = new Date().toISOString();
  const modelRequests = Number(stats?.modelRequests ?? 0) - modelRequestsBefore;
  const blockedL2Calls = Number(stats?.blockedL2Calls ?? 0) - blockedL2Before;
  const payload = parseStructured(response);
  const record = {
    recipeId: recipe.id,
    recipeName: recipe.name,
    attempt,
    ok: response?.isError !== true && !callError && payload?.ok === true,
    startedAt,
    finishedAt,
    elapsedMs,
    errorCode: callError?.code || payload?.code || (callError ? 'HUB_CALL_FAILED' : null),
    errorMessage: String(callError?.message || payload?.message || '').slice(0, 300),
    timedOut: timedOut || payload?.code === 'BATCH_TIMEOUT_OR_CANCELLED' || payload?.code === 'HUB_TIMEOUT',
    llmFallback: blockedL2Calls > 0 || payload?.code === 'ZERO_MODEL_L2_BLOCKED' || payload?.executionPath === 'l2_fallback',
    blockedL2Calls,
    drift: Array.isArray(payload?.driftDetected) && payload.driftDetected.length > 0,
    modelRequests,
    completedSteps: Number(payload?.completedSteps ?? 0),
    failedStep: payload?.failedStep ?? null,
    effect: payload?.effect ?? null,
    url: payload?.url ?? null,
    tabCleanup: payload?.tabCleanup ?? null,
    executionPath: payload?.executionPath ?? 'recipe_fast_path',
  };
  const verdict = classifyAttempt(record);
  record.status = verdict.ok ? 'success' : 'failure';
  record.reasons = verdict.reasons;
  return record;
}

async function runReentryScenario({ hub, recipe, timeoutMs, stats, kernel }) {
  const controller = new AbortController();
  let interruptedAfterStep = 0;
  stats.onStep = event => {
    if (event?.stepIndex === 1 && event?.ok !== false && interruptedAfterStep === 0) {
      interruptedAfterStep = event.stepIndex;
      controller.abort(new Error('okr-reentry-interrupt'));
    }
  };

  const firstStarted = performance.now();
  const firstResponse = await hub.callTool('browser_task', {
    goal: 'OKR 真实重入场景：中断',
    startUrl: recipe.startUrl,
    advanced: {
      recipe: recipe.name,
      recipeParams: recipe.params,
      fallbackToL2: false,
      keepSession: true,
      timeoutMs,
    },
  }, { signal: controller.signal }).catch(error => ({ isError: true, structuredContent: { ok: false, code: error?.code ?? 'INTERRUPTED', message: String(error?.message ?? error) } }));
  const firstElapsedMs = Math.round(performance.now() - firstStarted);
  stats.onStep = null;

  const firstPayload = parseStructured(firstResponse);
  const sessionId = firstPayload?.sessionId ?? null;
  if (!sessionId) {
    return {
      covered: false,
      reason: '中断后未保留 live session，无法验证同会话重入',
      interrupted: { ok: false, code: firstPayload?.code ?? null, elapsedMs: firstElapsedMs },
    };
  }

  const secondStarted = performance.now();
  const secondResponse = await hub.callTool('browser_task', {
    goal: 'OKR 真实重入场景：重入',
    advanced: {
      recipe: recipe.name,
      recipeParams: recipe.params,
      fallbackToL2: false,
      keepSession: true,
      sessionId,
      timeoutMs,
    },
  }, { signal: AbortSignal.timeout(timeoutMs) }).catch(error => ({ isError: true, structuredContent: { ok: false, code: error?.code ?? 'RESUME_FAILED', message: String(error?.message ?? error) } }));
  const secondElapsedMs = Math.round(performance.now() - secondStarted);
  const secondPayload = parseStructured(secondResponse);

  const stored = kernel.getRecipe(recipe.name);
  return {
    covered: true,
    scenario: 'interrupt_after_first_step_then_resume_same_session',
    recipe: recipe.name,
    interruptedAfterStep,
    interrupted: {
      ok: firstPayload?.ok === true,
      code: firstPayload?.code ?? null,
      effect: firstPayload?.effect ?? null,
      completedSteps: firstPayload?.completedSteps ?? 0,
      tabCleanup: firstPayload?.tabCleanup ?? null,
      sessionId,
      elapsedMs: firstElapsedMs,
    },
    interruptSemantics: {
      interruptedAfterStep,
      interruptedStepOp: recipe.steps?.[Math.max(0, interruptedAfterStep - 1)]?.op ?? null,
      nextStepOp: recipe.steps?.[interruptedAfterStep]?.op ?? null,
      dispatchUncertain: firstPayload?.dispatchUncertain === true,
      nextStepDispatched: firstPayload?.dispatchUncertain === true,
      nextStepAbortPoint: 'browser-batch.mjs 在派发下一步前调用 stepSignal.throwIfAborted()，中断后直接抛出、不派发',
      effectSource: 'effect=unknown 来自中断前已完成步骤的 mutated=true，而非派发不确定（dispatchUncertain=false 时 session 才保留为 kept_alive）',
      oracle: '页面状态而非被测代码自述：fixture /reentry-form 页面内 submits 计数器写入 #submit-count，重入批次第 4 步 read + 断言 step_text_includes「提交次数 1」',
      coveredScope: '仅覆盖「第 1 步完成后中断 → 同 session 重入整条配方 → 页面提交计数仍为 1」',
      notCovered: '未演练「第 2 步 click 已派发但结果不确定（dispatchUncertain=true）→ 重入不得重复提交」路径；该路径记为 Q3 前补强缺口',
    },
    resumed: {
      ok: secondPayload?.ok === true && secondResponse?.isError !== true,
      code: secondPayload?.code ?? null,
      completedSteps: secondPayload?.completedSteps ?? 0,
      url: secondPayload?.url ?? null,
      tabCleanup: secondPayload?.tabCleanup ?? null,
      elapsedMs: secondElapsedMs,
      doubleSubmitGuard: {
        verifiedBy: `配方断言 step_text_includes「提交次数 1」（步骤 4）`,
        passed: secondPayload?.ok === true && secondResponse?.isError !== true,
      },
    },
    kernelRecipeHealth: stored ? {
      successCount: stored.successCount ?? null,
      failureStreak: stored.failureStreak ?? null,
      disabled: stored.disabled ?? null,
    } : null,
  };
}

/* ------------------------------------------------------------------ *
 * 6. CLI
 * ------------------------------------------------------------------ */

function printHumanSummary(report) {
  const { summary, environment, validation, cleanup, reentry } = report;
  console.log(`配方集：${report.config.recipes} 条 × ${report.config.attemptsPerRecipe} 次 = ${summary.attempts} 次真实尝试`);
  console.log(`成功 ${summary.successes} / 失败 ${summary.failures}（超时 ${summary.timeouts}，LLM 回退 ${summary.llmFallbacks}，漂移 ${summary.drifts}）`);
  console.log(`R0 = ${summary.r0}；L0 P50=${summary.l0.p50Ms}ms P95=${summary.l0.p95Ms}ms max=${summary.l0.maxMs}ms`);
  console.log(`配方集指纹 ${environment.recipeSetHash}`);
  console.log(`fixture 指纹 ${environment.fixtureHash}`);
  console.log(`Node ${environment.nodeVersion} / Chrome ${environment.chromeVersion} / playwright-core ${environment.playwrightCore}`);
  console.log(`重入场景：${reentry?.covered ? '已覆盖' : `未覆盖（${reentry?.reason ?? '未知'}）`}`);
  console.log(`清理：profile 创建 ${cleanup.profilesCreated} / 删除 ${cleanup.profilesRemoved} / 残留 ${cleanup.residualProfiles}；临时根目录已删除=${cleanup.tempRootRemoved}`);
  console.log(`校验：${validation?.ok ? '通过' : `失败 → ${(validation?.errors ?? []).join('; ')}`}`);
}

async function main() {
  let options;
  try {
    options = parseArgs(process.argv.slice(2));
  } catch (error) {
    console.error(`[okr-recipe-real-baseline] 参数错误：${error.message}`);
    process.exit(2);
    return;
  }

  if (options.selfTest) {
    const verdict = runSelfTest();
    if (verdict.ok) {
      console.log('[okr-recipe-real-baseline] self-test: ok');
      process.exit(0);
      return;
    }
    console.error('[okr-recipe-real-baseline] self-test: failed');
    for (const failure of verdict.failures) console.error(`  - ${failure}`);
    process.exit(1);
    return;
  }

  let report;
  try {
    report = await runRealBaseline(options);
  } catch (error) {
    console.error(`[okr-recipe-real-baseline] 环境失败（fail-closed）：${error?.code ?? ''} ${error?.message ?? error}`);
    process.exit(2);
    return;
  }

  if (options.out) {
    const outPath = path.resolve(options.out);
    await mkdir(path.dirname(outPath), { recursive: true });
    await writeFile(outPath, `${JSON.stringify(report, null, 2)}\n`, 'utf8');
    console.error(`[okr-recipe-real-baseline] 证据已写入 ${outPath}`);
  }

  if (options.json) console.log(JSON.stringify(report, null, 2));
  else printHumanSummary(report);

  process.exit(report.validation?.ok ? 0 : 1);
}

if (process.argv[1] && path.resolve(process.argv[1]) === fileURLToPath(import.meta.url)) {
  main().catch(error => {
    console.error(`[okr-recipe-real-baseline] 未预期失败：${error?.stack ?? error}`);
    process.exit(2);
  });
}
