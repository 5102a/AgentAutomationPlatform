import assert from 'node:assert/strict';
import { readFile } from 'node:fs/promises';
import { test } from 'node:test';

/**
 * WEB-02 静态布局与移动模拟契约。
 *
 * 这些断言锁定面板在桌面 / 窄屏 / 移动模拟下的最小响应式与触控目标约束：
 * - 声明 viewport，避免移动模拟按 980px 布局视口渲染
 * - 宽度受视口约束，而不是固定 540px 溢出
 * - 窄屏头部、浮层、toast、弹窗操作区可换行或收窄
 * - 触屏（coarse pointer）下可见交互目标至少 24x24 CSS px
 */

const html = await readFile(new URL('./pair.html', import.meta.url), 'utf8');
const js = await readFile(new URL('./pair.js', import.meta.url), 'utf8');
const css = await readFile(new URL('./popup.css', import.meta.url), 'utf8');
const tokens = await readFile(new URL('./tokens.css', import.meta.url), 'utf8');

function block(source, pattern, label) {
  const match = source.match(pattern);
  assert.ok(match, `缺少 ${label}`);
  return match[1];
}

test('pair.html 声明移动视口 width=device-width 与 initial-scale=1', () => {
  const meta = html.match(/<meta\s+name=["']viewport["']\s+content=["']([^"']+)["']/i);
  assert.ok(meta, 'pair.html 必须包含 <meta name="viewport">');
  assert.match(meta[1], /(?:^|[,;\s])width\s*=\s*device-width(?:$|[,;\s])/i);
  assert.match(meta[1], /(?:^|[,;\s])initial-scale\s*=\s*1(?:$|[,;\s])/i);
});

test('html/body 与 .app 宽度受视口约束，桌面保留 540px 上限', () => {
  const base = block(css, /@layer\s+base\s*\{([\s\S]*?)\n\}/, '@layer base');
  const htmlBody = block(base, /html,\s*body\s*\{([^}]*)\}/, 'html, body 规则');
  const app = block(css, /\.app\s*\{([^}]*)\}/, '.app 规则');
  assert.match(htmlBody, /max-width\s*:\s*var\(--popup-width\)/, 'html, body 应保留 --popup-width 上限');
  assert.doesNotMatch(htmlBody, /(?:^|[;\s])width\s*:\s*var\(--popup-width\)/, 'html, body 不得固定 width: var(--popup-width)');
  assert.match(htmlBody, /width\s*:\s*100%/, 'html, body 宽度应跟随视口');
  assert.match(app, /max-width\s*:\s*var\(--popup-width\)/, '.app 应保留 --popup-width 上限');
  assert.doesNotMatch(app, /(?:^|[;\s])width\s*:\s*var\(--popup-width\)/, '.app 不得固定 width: var(--popup-width)');
  assert.match(app, /width\s*:\s*100%/, '.app 宽度应跟随视口');
  assert.match(tokens, /--popup-width\s*:\s*540px/, '桌面面板宽度基线应保持 540px');
});

test('工具栏弹窗在 Chrome 初始小视口下仍能撑开，短视口限制仅用于普通页面', () => {
  assert.match(js, /chrome\.extension\?\.getViews\(\{ type: 'popup' \}\)\.includes\(window\)[\s\S]*?classList\.add\('is-popup'\)/);
  assert.match(css, /html\.is-popup\s*\{\s*min-width:\s*var\(--popup-width\)/);
  assert.match(css, /@media\s*\(max-height: 600px\)\s*\{\s*html:not\(\.is-popup\),\s*html:not\(\.is-popup\) :is\(body, \.app\)/);
});

test('窄屏与矮视口存在响应式约束，浮层与 toast 不溢出视口', () => {
  assert.match(css, /@media\s*\(max-width\s*:\s*\d+px\)\s*\{[\s\S]*\.p-head\s*\{[\s\S]*flex-wrap\s*:\s*wrap/, '窄屏头部必须允许换行');
  assert.match(css, /@media\s*\(max-width\s*:\s*\d+px\)\s*\{[\s\S]*\.modal-foot\s*\{[\s\S]*flex-wrap\s*:\s*wrap/, '窄屏弹窗操作区必须允许换行');
  assert.match(css, /@media\s*\(max-height\s*:\s*\d+px\)\s*\{[\s\S]*max-height\s*:\s*100d?vh/, '矮视口必须把面板高度约束到视口内');

  const toast = block(css, /\.toast\s*\{([^}]*)\}/, '.toast 规则');
  assert.match(toast, /max-width\s*:\s*calc\(100vw\s*-/, '.toast 必须限制最大宽度，避免窄屏横向溢出');
  assert.match(toast, /white-space\s*:\s*normal/, '.toast 必须允许换行');
  assert.doesNotMatch(toast, /white-space\s*:\s*nowrap/, '.toast 不得强制不换行');

  const ddMenu = block(css, /\.dd-menu\s*\{([^}]*)\}/, '.dd-menu 规则');
  assert.match(ddMenu, /max-width\s*:\s*[^;]*100vw/, '.dd-menu 必须受视口宽度约束');
  assert.match(ddMenu, /max-height\s*:\s*[^;]*100d?vh/, '.dd-menu 必须受视口高度约束');

  const modal = block(css, /\.modal\s*\{([^}]*)\}/, '.modal 规则');
  assert.match(modal, /max-height\s*:\s*\d+%/, '.modal 必须限制最大高度并可滚动');
  assert.match(modal, /overflow-y\s*:\s*auto/, '.modal 必须可滚动');
});

test('触屏（pointer: coarse）下可见交互目标至少 24x24 CSS px', () => {
  const coarse = block(css, /@media\s*\(pointer\s*:\s*coarse\)\s*\{([\s\S]*?)\n\}/, '@media (pointer: coarse)');
  assert.match(coarse, /#conn-jump\s*\{[\s\S]*min-height\s*:\s*24px/, '触屏下连接状态按钮至少 24px 高');
  assert.match(coarse, /\.radio-label\s+input\s*\{[\s\S]*(?:width|min-width)\s*:\s*24px/, '触屏下单选/复选输入至少 24px');
  assert.match(coarse, /\.radio-label\s+input\s*\{[\s\S]*(?:height|min-height)\s*:\s*24px/, '触屏下单选/复选输入至少 24px');
  assert.match(coarse, /\.switch\s*\{[\s\S]*min-height\s*:\s*24px/, '触屏下开关标签至少 24px 高');
});

test('响应式与触控规则不引入硬编码颜色、字重或内联样式', () => {
  const responsiveStart = css.indexOf('@media (max-width:');
  assert.ok(responsiveStart >= 0, 'popup.css 必须包含窄屏 @media (max-width: ...) 规则');
  const responsive = css.slice(responsiveStart);
  assert.doesNotMatch(responsive, /#[0-9a-f]{3,8}\b|rgba?\(/i, '响应式规则不得硬编码颜色');
  assert.doesNotMatch(responsive, /font-weight\s*:\s*(?:[7-9]\d{2}|bold|bolder)/i, '响应式规则不得使用 700+ 字重');
  assert.doesNotMatch(html, /\sstyle\s*=\s*["']/, 'pair.html 不得使用内联 style');
});
