import assert from 'node:assert/strict';
import { existsSync, readFileSync, readdirSync } from 'node:fs';
import { fileURLToPath } from 'node:url';
import { test } from 'node:test';

/**
 * UIG 设计系统的**静态**护栏（Wave B，对标 ACP `tests/web-design-system.test.ts`）。
 *
 * 只用 `node:test` + `node:assert/strict`，零第三方依赖：不引入 PostCSS，也不
 * 启动浏览器。这里守的都是「读源码就能判死」的硬约束——颜色令牌化、z-index 收口、
 * 焦点不可丢、微字下限、双断点、常驻表面不模糊、门禁同色契约。运行期表现（真实
 * 计算色、渲染出的 DOM 字号、1920 对齐）由 `tests/browser.e2e.ts` 与人工截图复核，
 * 两边分工不同：这里防回归回写，那里防实际渲染漂移。
 *
 * 为什么颜色检查要**剔除注释**：这几份样式表的注释里有大量设计口径说明，例如
 * 「灰紫 #8C87A8 绝不复用 warn」——它是文档，不是取值。测试只对声明体生效。
 */

const root = fileURLToPath(new URL('../', import.meta.url));
const styles = 'apps/uig/src/styles/';
/** 五份页面样式表：除 `tokens.css` 外，字面颜色必须为 0。 */
const PAGES = [
  `${styles}app.css`,
  `${styles}factory.css`,
  `${styles}persona.css`,
  `${styles}topology.css`,
  'apps/uig/src/improvements.css',
];
const TOKENS = `${styles}tokens.css`;

const read = (file: string) => readFileSync(new URL(`../${file}`, import.meta.url), 'utf8');
const stripComments = (css: string) => css.replace(/\/\*[\s\S]*?\*\//g, () => '');

/** `url(...)` 里的内容不算颜色；其余按 ACP 的口径判字面颜色。 */
function colorLiterals(css: string): string[] {
  const bare = stripComments(css).replace(/url\([^)]*\)/g, 'url()');
  const hex = bare.match(/#[0-9a-fA-F]{3,8}(?![0-9a-zA-Z_-])/g) ?? [];
  const fn = bare.match(/(?<![\w-])(?:rgba?|hsla?|hwb)\(/gi) ?? [];
  return [...hex, ...fn];
}

test('除 tokens.css 外，五份页面样式表没有字面颜色', () => {
  const offenders: Record<string, string[]> = {};
  for (const file of PAGES) {
    assert.ok(existsSync(new URL(`../${file}`, import.meta.url)), `${file} 必须存在`);
    const found = colorLiterals(read(file));
    if (found.length) offenders[file] = found;
  }
  assert.deepEqual(
    offenders,
    {},
    '这些文件仍有字面颜色，必须改成 var(--...) 令牌（颜色只在 tokens.css 定义）',
  );
  // tokens.css 才是字面颜色的唯一家园：它必须真的携带大量取值。
  assert.ok(colorLiterals(read(TOKENS)).length > 50, 'tokens.css 是字面颜色唯一允许出现的地方');
});

test('页面样式表引用的每个 var(--*) 都在 tokens.css 或本文件里定义', () => {
  const declared = (css: string) =>
    new Set([...css.matchAll(/^\s*(--[a-z0-9-]+)\s*:/gm)].map(match => match[1]!));
  const global = declared(read(TOKENS));
  const missing = new Map<string, string[]>();
  for (const file of PAGES) {
    const css = stripComments(read(file));
    const local = declared(css);
    for (const match of css.matchAll(/var\(\s*(--[a-z0-9-]+)/g)) {
      const name = match[1]!;
      if (global.has(name) || local.has(name)) continue;
      // 运行时由 React 内联 style 提供的自定义属性（带内联 fallback）不算缺失；
      // 只报告既没有全局定义、也没有本文件定义、也没有 fallback 的名字。
      if (new RegExp(`var\\(\\s*${name}\\s*,`).test(css)) continue;
      const files = missing.get(name) ?? [];
      files.push(file);
      missing.set(name, files);
    }
  }
  assert.deepEqual([...missing.entries()], [], '这些 CSS 变量被引用但任何地方都没有定义');
});

test('z-index 只允许 var(--z-*)、0、auto 与负值', () => {
  for (const file of PAGES) {
    for (const match of stripComments(read(file)).matchAll(/(^|[{;\s])z-index\s*:\s*([^;}]+)/g)) {
      const value = match[2]!.trim();
      assert.match(
        value,
        /^(?:var\(--z-[a-z-]+\)|calc\(var\(--z-[a-z-]+\)\s*[-+]\s*\d+\)|0|auto|-?\d+)$/,
        `${file}: z-index ${value} —— 非负整数层级必须走 --z-* 令牌（允许 0 / auto）`,
      );
      if (/^-?\d+$/.test(value)) assert.ok(Number(value) <= 0, `${file}: z-index ${value} 必须是 0 或负值`);
    }
  }
});

test('不得裸写 outline:none / outline:0 而不给同选择器的 :focus-visible 替代', () => {
  // 口径比 ACP 原文更严一点：替代必须挂在**同一个选择器**的 `:focus-visible` 上。
  // 「别处某个选择器有焦点环」不足以证明这一处可及——那正是 Wave A 修 cmdk 时
  // 踩过的坑（`outline: none !important` 让整块面板全程无环）。
  for (const file of PAGES) {
    const css = stripComments(read(file));
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      const selector = match[1]!.trim();
      const body = match[2]!;
      if (!/(?:^|[;{\s])outline(?:-style)?\s*:\s*(?:none|0)\b/.test(body)) continue;
      // 允许两种写法：规则本身就在 `:focus-visible` / `:focus` 里（此时同一条规则
      // 必须另有可见指示），或正文里的 `outline: none` 只是兜底、真正的环在紧随其后的
      // `[x]:focus` 规则上——后者按选择器同源判定。
      const inFocusRule = /:focus(-visible)?/.test(selector) && /(outline|box-shadow)\s*:/.test(body);
      const base = selector.replace(/\s*:where\([^)]*\)/g, '').split(',')[0]!.trim();
      const siblingRing = [...css.matchAll(/([^{}]+)\{([^{}]*)\}/g)].some(other => {
        const s = other[1]!.trim();
        if (!s.includes(':focus-visible') && !s.includes(':focus')) return false;
        if (!/(outline|box-shadow)\s*:/.test(other[2]!)) return false;
        return s.includes(base);
      });
      assert.ok(inFocusRule || siblingRing,
        `${file}: ${selector} 用了 outline:none，但同一元素没有 :focus-visible 的可见替代`);
    }
  }
});

test('字号下限 11px：不得出现小于 11px 的 font-size', () => {
  const tooSmall: string[] = [];
  for (const file of PAGES) {
    for (const match of stripComments(read(file)).matchAll(/\bfont-size\s*:\s*([^;}]+)/g)) {
      const value = match[1]!.trim();
      for (const px of value.matchAll(/(\d+(?:\.\d+)?)px/g)) {
        const size = Number(px[1]);
        if (size < 11) tooSmall.push(`${file}: font-size ${value}（${size}px < 11px）`);
      }
    }
  }
  assert.deepEqual(tooSmall, [], '微字必须提升到 var(--fs-xs)（11px）或更高');
  // 字号必须走刻度令牌，不能写裸 px（clamp() 里的标题大字号除外）。
  const literals: string[] = [];
  for (const file of PAGES) {
    for (const match of stripComments(read(file)).matchAll(/\bfont-size\s*:\s*([^;}]+)/g)) {
      const value = match[1]!.trim();
      if (value.startsWith('var(') || value.startsWith('clamp(') || value === 'inherit') continue;
      literals.push(`${file}: font-size ${value}`);
    }
  }
  assert.deepEqual(literals, [], '字号必须引用 --fs-* 刻度令牌');
});

/**
 * SVG 里的 `fontSize` 是 **viewBox 单位**，不是 CSS px：同一个 `fontSize="3.5"` 在
 * 34px 小人上只有约 2.6 CSS px，而 CSS 侧的 11px 下限检查完全看不见它。Wave B 就
 * 在体素小人的胸前工牌上踩到这一条（静态 CSS 全绿、渲染出的 DOM 里却有一个 3.5px
 * 文本节点）。既然它的可读性取决于运行时 `size`，就不允许再把文字画进 SVG：短码
 * 之类的小信息放进 `aria-label` 或普通 DOM 文本，两条路都不受缩放影响。
 */
test('TSX 不再把文字画进 SVG（fontSize 是 viewBox 单位，无法保证 11px 下限）', () => {
  const ui = 'apps/uig/src/';
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
      const path = `${dir}${entry.name}`;
      if (entry.isDirectory()) { walk(`${path}/`); continue; }
      if (!entry.name.endsWith('.tsx')) continue;
      stripComments(read(path)).split('\n').forEach((line, index) => {
        if (/\bfontSize\s*=/.test(line) || /\bfont-size\s*:/.test(line)) {
          offenders.push(`${path}:${index + 1} ${line.trim().slice(0, 80)}`);
        }
      });
    }
  };
  walk(ui);
  assert.deepEqual(offenders, [], 'SVG 文字改用 aria-label 或 DOM 文本，别写死 viewBox 字号');
});

/** Tailwind 的 `text-[11.5px]` 同样是 CSS px，绕过了样式表里的 11px 下限。 */
test('TSX 里的 text-[Npx] 也不得低于 11px', () => {
  const ui = 'apps/uig/src/';
  const offenders: string[] = [];
  const walk = (dir: string) => {
    for (const entry of readdirSync(new URL(`../${dir}`, import.meta.url), { withFileTypes: true })) {
      const path = `${dir}${entry.name}`;
      if (entry.isDirectory()) { walk(`${path}/`); continue; }
      if (!entry.name.endsWith('.tsx')) continue;
      for (const match of read(path).matchAll(/text-\[(\d+(?:\.\d+)?)px\]/g)) {
        if (Number(match[1]) < 11) offenders.push(`${path}: text-[${match[1]}px]`);
      }
    }
  };
  walk(ui);
  assert.deepEqual(offenders, [], '微字下限 11px 同样约束 JSX 里的任意值字号');
});

test('断点只用 1180px / 640px 两档（含窄屏 1179 / 639 的可读变体）', () => {
  const ALLOWED = new Set(['1180px', '1179px', '640px', '639px']);
  const offenders: string[] = [];
  for (const file of PAGES) {
    for (const match of stripComments(read(file)).matchAll(/@media([^{]+)\{/g)) {
      const params = match[1]!.trim();
      if (/prefers-reduced-motion|prefers-color-scheme|hover:\s*hover|pointer:\s*/.test(params)) continue;
      for (const width of params.matchAll(/(?:max|min)-width\s*:\s*([\d.]+px)/g)) {
        if (!ALLOWED.has(width[1]!)) offenders.push(`${file}: @media ${params}（断点 ${width[1]}）`);
      }
    }
  }
  assert.deepEqual(offenders, [], 'ACP §2.5：全站只允许 1180px 与 640px 两档断点');
});

test('常驻与滚动表面不使用 backdrop-filter（瞬态弹层之外为零）', () => {
  // 全站收敛到 0：命令面板等瞬态层也改成实体暗面，模糊会与底层每帧重绘一起合成。
  const offenders: string[] = [];
  for (const file of PAGES) {
    const css = stripComments(read(file));
    for (const match of css.matchAll(/([^{}]+)\{([^{}]*)\}/g)) {
      if (!/backdrop-filter\s*:/.test(match[2]!)) continue;
      offenders.push(`${file}: ${match[1]!.trim()}`);
    }
  }
  assert.deepEqual(offenders, [], 'ACP §2.0：固定顶栏与滚动页面不用实时背景模糊，改实体暗面');
});

test('门禁配色同色契约：跳过的前景 / 底色 / 描边都指向失败', () => {
  const tokens = read(TOKENS);
  // `tests/browser.e2e.ts` 逐字节比对 `.gate-skipped strong` 与 `.gate-failed strong`
  // 的 computed color；只要这三条别名还指向失败，两边就恒等。
  assert.match(tokens, /--gate-skipped-fg:\s*var\(--gate-failed-fg\);/);
  assert.match(tokens, /--gate-skipped-bg:\s*var\(--gate-failed-bg\);/);
  assert.match(tokens, /--gate-skipped-border:\s*var\(--gate-failed-border\);/);
  // 反过来：失败的三个值必须是真的具体取值（不能是空的或自引用）。
  assert.match(tokens, /--gate-failed-fg:\s*#[0-9A-Fa-f]{6};/);
  assert.match(tokens, /--gate-failed-bg:\s*rgba\(/);
  assert.match(tokens, /--gate-failed-border:\s*rgba\(/);
});

test('页面四边边距与宽屏边界绑同源令牌，1920 下顶栏与内容左缘对齐', () => {
  const tokens = read(TOKENS);
  const app = read(`${styles}app.css`);
  const persona = read(`${styles}persona.css`);
  assert.match(tokens, /--pad-page:\s*16px;/, '桌面内边距 16px');
  assert.match(tokens, /@media \(max-width: 640px\)[\s\S]*--pad-page:\s*14px;/, '窄屏内边距 14px');
  assert.match(tokens, /--wrap-max:\s*100%;/, '内容铺满容器，不二次居中限宽');
  // 顶栏、主网格与视图容器都吃同一个令牌，不再各写 22px。
  assert.match(app, /\.top-inner\s*\{[^}]*padding:\s*0 var\(--pad-page\);/, '.top-inner 用 --pad-page');
  assert.match(app, /\.layout\s*\{[^}]*max-width:\s*var\(--wrap-max\);/, '.layout 用 --wrap-max');
  assert.match(app, /\.layout\s*\{[^}]*padding:[^;]*var\(--pad-page\)/, '.layout 用 --pad-page');
  assert.match(app, /\.viewport\s*\{[^}]*max-width:\s*var\(--wrap-max\);/, '.viewport 用 --wrap-max');
  assert.match(app, /\.viewport\s*\{[^}]*padding:[^;]*var\(--pad-page\)/, '.viewport 用 --pad-page');
  assert.match(persona, /\.top-telemetry-bar\s*\{[^}]*padding:\s*0 var\(--pad-page\);/, '遥测条用 --pad-page');
  assert.doesNotMatch(app, /max-width:\s*1460px/, '旧的 1460px 双栏限宽已删除');
});

test('tokens.css 补齐语义表面、边框、阴影、字号与层级令牌', () => {
  const tokens = read(TOKENS);
  const required = [
    '--surface-panel', '--surface-panel-elevated', '--surface-overlay', '--surface-subtle', '--surface-scrim',
    '--border-cyan', '--border-emerald', '--border-amber', '--border-danger', '--border-violet',
    '--violet-400', '--violet-bg', '--shadow-elevated', '--shadow-popover',
    '--fs-xs', '--fs-sm', '--fs-caption', '--fs-base', '--fs-body', '--fs-md', '--fs-lg', '--fs-xl',
    '--z-base', '--z-overlay', '--z-sticky', '--z-rail', '--z-topbar', '--z-drawer', '--z-dialog', '--z-toast',
    '--pad-page', '--wrap-max',
  ];
  for (const name of required) {
    assert.match(tokens, new RegExp(`\\n\\s*${name}:`), `tokens.css 缺少 ${name}`);
  }
  // 字号刻度必须落在 ACP 口径上：11 / 12 / 12.5 / 13 / 14 / 16 / 20 / 26。
  const scale: Record<string, string> = {
    '--fs-xs': '11px', '--fs-sm': '12px', '--fs-caption': '12.5px', '--fs-base': '13px',
    '--fs-body': '14px', '--fs-md': '16px', '--fs-lg': '20px', '--fs-xl': '26px',
  };
  for (const [name, value] of Object.entries(scale)) {
    assert.match(tokens, new RegExp(`${name}:\\s*${value.replace('.', '\\.')};`), `${name} 必须是 ${value}`);
  }
  // 透明度阶梯的族名必须各有不透明基准色，否则 `--t-X-aNN` 无从谈起。
  const families = new Set([...tokens.matchAll(/(?:^|\n)\s*(--t-[a-z0-9-]+?)-a\d+\s*:/g)].map(m => m[1]!));
  assert.ok(families.size >= 20, `透明度阶梯承载了 ${families.size} 个色相族`);
  for (const family of families) {
    assert.match(tokens, new RegExp(`\\n\\s*${family}:\\s*#[0-9A-Fa-f]{6};`), `族 ${family} 缺少不透明基准色`);
  }
});
