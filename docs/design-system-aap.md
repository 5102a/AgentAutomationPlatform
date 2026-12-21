# AAP 统一设计系统（v1.0）

本文档固化 AAP 自身仓库内的单一真源（Single Source of Truth）设计系统与 Token 映射契约，覆盖 Chrome 扩展弹窗面板（后续可平滑复用到 AAP 其它前端面板）。

## 上游参考与零耦合边界

- 上游只读参考：AetherDesk Unified Design System v2.0（Spatial Dark / Porcelain Light、4px 栅格、三阶克制字重、Phosphor Icons Regular v2.1.1）。
- 运行期依赖：零。所有 Token 与精简 SVG 图标路径均已固化在 AAP 仓内，不依赖外部仓库或根运行时 npm 包。
- 单一真源目录（随 Chrome 扩展自动打包，无需改动 `scripts/aap-bundle.mjs`）：
  - `mcp/browser_task/stagehand-extension/design-tokens.json`：结构化 Token 真源。
  - `mcp/browser_task/stagehand-extension/tokens.css`：CSS Custom Properties 与级联层真源（`@layer reset, tokens, base, components, utilities`）。
  - `mcp/browser_task/stagehand-extension/icons.mjs`：Phosphor Icons Regular v2.1.1（`256×256` 光学网格，MIT）零依赖 SVG 助手。

## 核心规范与映射表

| 维度 | AetherDesk v2.0 参考 | AAP v1.0 固化值 |
| --- | --- | --- |
| 默认主题 | Spatial Dark | `:root, [data-theme="dark"], .dark`（`color-scheme: dark`，画布 `#0a0e17`） |
| 浅色主题 | Porcelain Light | `@media (prefers-color-scheme: light)` 自动切换 + `[data-theme="light"], .light` 显式覆写（画布 `#f3f6fb`） |
| 字体族 | Inter + CJK Humanist + JetBrains Mono | `--font-display`、`--font-sans`、`--font-mono`（数字/版本/计数/代码启用 `tabular-nums`） |
| 字重 | 严格三阶 400 / 500 / 600 | `--weight-regular: 400`、`--weight-medium: 500`、`--weight-semibold: 600`，禁用 `700`/`800`/`900`/`bold` |
| 间距栅格 | 4px 基准 + 内紧外松组件间距 | `--space-1..8`（4/8/12/16/20/24/32px）、`--gap-inline: 6px`、`--gap-control: 8px`、`--gap-grid: 12px`、`--pad-card-sm: 14px`、`--pad-card-lg: 18px`、`--gap-section: 18px` |
| 控件比例 | XS/SM/MD/LG | `--ctrl-h-xs: 22px`、`--ctrl-h-sm: 28px`、`--ctrl-h-md: 34px`、`--ctrl-h-lg: 40px` 及对应圆角令牌 |
| 动效纪律 | 150ms / 220ms 标准缓动 | `--motion-fast: 150ms`、`--motion-base: 220ms`、`--ease-standard: cubic-bezier(0.2, 0, 0, 1)`，并在 `@media (prefers-reduced-motion: reduce)` 下归零 |
| 图标库 | Phosphor Icons Regular（禁用 Emoji 与杂乱字符图标） | 全部替换 `＋` / `⧉` / `✕` / `⇄` / `⚡` 及手绘折线 SVG 为 `viewBox="0 0 256 256"` 的 Phosphor Regular SVG |

## 扩展面板迁移要点

- `mcp/browser_task/stagehand-extension/pair.html`：显式声明 `<meta name="color-scheme" content="dark light">`，按 `tokens.css` → `popup.css` 顺序加载，消除全部内联 `style` 与字符图标，补齐 `role="tablist"` / `role="tab"` / `role="tabpanel"`、`aria-controls` / `aria-labelledby`、`aria-label`（含纯图标按钮与关闭按钮）、`<button id="conn-jump">` 及 `role="alert"` 告警语义。
- `mcp/browser_task/stagehand-extension/popup.css`：全部规则收敛至 `@layer reset/base/components/utilities`，零硬编码色值（`#hex`、`rgb()`、`rgba()`）、零 `>=700` 字重、零硬编码动效时长、零重复定义核心颜色 Token；补齐 `:focus-visible` 焦点环、高对比友好的 Tab 选中指示器底线与克制滚动条。
- `mcp/browser_task/stagehand-extension/pair.js`：复用 `icons.mjs` 的 `createIconElement()` 渲染勾选与删除图标，去除 `innerHTML` 拼接 SVG 与 `.style.*` 内联操作；支持 Tab 左右方向键切换；为动态 Header 行开关与输入框补充 `aria-label`；完整保留总开关、MCP 隔离提示（`忽略插件手动配置`）和 Chrome Profile 配对流程。

## 静态门禁与验证命令

- 正常校验（退出码 `0`）：`node scripts/check-design-tokens.mjs`（亦可通过 `pnpm run check:design-tokens` 调用）
- 负向自检（验证 18 类违规样例均被拦截并返回非零语义，含双浅色块漂移与非末尾 `prefers-reduced-motion`）：`node scripts/check-design-tokens.mjs --self-test`
- 专项单测：`node --test mcp/browser_task/stagehand-extension/design-system.test.mjs`
- 54 张视觉证据矩阵（3 面板 × 3 宽度 × 2 主题 × 3 轮，固定提交/配置可复算，含令牌同步、可访问性与同状态对比门禁）：`node scripts/okr-design-system-visual-matrix.mjs --out <report.json> --screenshots <dir>`；说明与冻结结果见 [设计系统视觉证据矩阵](okr/design-system-visual-matrix.md)
- 视觉矩阵纯函数回归：`node --test tests/okr-design-system-visual-matrix.test.mjs`

`scripts/check-design-tokens.mjs` 按目录动态扫描 HTML、组件 CSS 与由 HTML `<script>` 及相对 `import` 发现的 UI JS 模块，校验 JSON/CSS 令牌漂移、硬编码颜色、禁用字重、未定义 CSS 变量、硬编码动效时长、内联样式、禁用字符图标/Emoji、非 Phosphor SVG 与纯图标按钮可访问性名称。
