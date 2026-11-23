# UIG 设计系统

[知识库入口](README.md) · [工程 Harness](harness.md#十七uig-设计系统护栏wave-b对标-acp-2--4--8) · [现行架构](architecture.md)

本页是 UIG（工作台）样式层的唯一目录：颜色、字号、间距、层级与阴影只在
[tokens.css](../apps/uig/src/styles/tokens.css) 定义，5 份页面样式表只消费令牌。口径对标
ACP 设计系统（`acp-design-system.md` §2 / §4 / §8），实施于 M7 Wave B（`2026-11-23`），由
[tests/uig-design-system.test.ts](../tests/uig-design-system.test.ts) 静态守卫。

## 一、三条纪律

1. **一套令牌**：颜色、字号、间距、圆角、阴影、层级只在 `tokens.css` 出现字面值。页面样式表
   写 `var(--...)`，不写 `#hex` / `rgb()` / `hsl()`。
2. **替换，不叠加**：改配色改令牌值，不给旧规则再盖一层覆盖。
3. **实体面优先**：固定与滚动表面用不透明实色 + 1px 描边 + 层次阴影；不用实时背景模糊
   （`backdrop-filter` 全站为 0，ACP §2.0）。

## 二、颜色

### 2.1 语义表面

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--surface-panel` | `var(--obsidian-800)` | 卡片、表格头、HUD 实体面 |
| `--surface-panel-elevated` | `var(--obsidian-850)` | 抽屉、命令面板、浮层 |
| `--surface-overlay` | `var(--obsidian-900)` | 顶栏、遥测条 |
| `--surface-subtle` | `rgba(5, 8, 15, .55)` | 读数井、代码块 |
| `--surface-scrim` | `rgba(5, 8, 15, .62)` | 遮罩（抽屉 / 模态共用） |
| `--hover-veil` / `--press-veil` | 6% / 12% 青蓝 | 悬停 / 按下提亮 |

### 2.2 语义边框

`--border-cyan` / `--border-cyan-soft` / `--border-cyan-strong` / `--border-emerald` /
`--border-amber` / `--border-danger` / `--border-violet` / `--border-unknown`。组件优先取这些语义
别名，而不是直接挑透明度档位。

### 2.3 透明度阶梯

族名固定一个色相，后缀 `-aNN` 是百分位透明度（`a06` = 6%）。例如：

| 族 | 基准色 | 示例档位 |
| --- | --- | --- |
| `--t-cyan-400` | `#34D3F5` | `--t-cyan-400-a04` … `--t-cyan-400-a55` |
| `--t-emerald-400` | `#2FDDA0` | `--t-emerald-400-a08` … `--t-emerald-400-a50` |
| `--t-amber-400` | `#FFC45C` | `--t-amber-400-a12` … `--t-amber-400-a85` |
| `--t-danger-400` | `#FF6A76` | `--t-danger-400-a07` … `--t-danger-400-a80` |
| `--t-unknown-400` | `#8C87A8` | `--t-unknown-400-a12` … `--t-unknown-400-a50` |
| `--t-deep` / `--t-page` / `--t-raised` … | 深曜石各层 | 各种半透明深底 |

同一族所有档位只差透明度；换色相只改该族的 `--t-<族>` 基准值。新增颜色**只能**从 tokens.css 取，
不得回写 `rgba()`。

### 2.4 状态色

`--state-{ready,running,attention,danger,muted,unknown}-{bg,fg,line}`。灰紫 `--state-unknown-*`
是「状态未知」，绝不复用琥珀（待办）或警示红（失败）——「不知道」不是「坏了」。

### 2.5 门禁同色契约（不可改）

`--gate-skipped-{fg,bg,border}` 必须逐条指向 `--gate-failed-*`。`tests/browser.e2e.ts` 会逐字节
比对 `.gate-skipped strong` 与 `.gate-failed strong` 的 computed color，两者必须完全相同；
「跳过」不得退化成灰色。

## 三、字号刻度

| 令牌 | 值 | 用途 |
| --- | --- | --- |
| `--fs-xs` | 11px | 角标、计数（**下限**） |
| `--fs-sm` | 12px | 结构说明字 |
| `--fs-caption` | 12.5px | 元信息、标签 |
| `--fs-base` | 13px | 密集列表正文 |
| `--fs-body` | 14px | 正文与控件（页面基准） |
| `--fs-md` | 16px | 强调段 |
| `--fs-lg` | 20px | 统计数字 |
| `--fs-xl` | 26px | 页内大标题 |

11px 是下限：低于它的字在 1440 等距投影和窄屏上都读不出来。页面样式表只允许引用这些令牌，
唯一的例外是 `clamp()` 里的标题大字号。

## 四、间距、圆角与层级

- 4px 基刻度：`--space-0`(0) / `--space-1`(4) / `--space-2`(8) / `--space-3`(12) / `--space-4`(16) /
  `--space-5`(20) / `--space-6`(24) / `--space-8`(32)。
- 页面四边内边距：`--pad-page`（桌面 16 / `<=640px` 14）。顶栏、遥测条、`.layout` / `.viewport`
  全部绑这一个令牌，1920 宽屏下左右边界严格对齐。内容宽取 `--wrap-max: 100%`（不二次居中限宽）。
- 圆角：`--radius-xs`(6) / `--radius-sm`(8) / `--radius-md`(12) / `--radius-lg`(16) / `--radius-xl`(22)。
- 层级（全站只用这几档）：`--z-base`(1) / `--z-overlay`(10) / `--z-sticky`(20) / `--z-rail`(30) /
  `--z-topbar`(40) / `--z-drawer`(60) / `--z-dialog`(80) / `--z-dialog-top`(81) / `--z-toast`(90)。

## 五、断点

只用两档：`1180px`（多栏变单栏、导航轨转横排）与 `640px`（手机）。窄屏抽屉的 JS 判定
（[persona-drawer.tsx](../apps/uig/src/components/persona/persona-drawer.tsx)）用 `(max-width: 1179px)`，
与 CSS 的 `1180px` 互补，边界不重不漏。

## 六、焦点与动效

- 焦点：全站唯一一套 `--focus-ring`（`2px solid var(--cyan-400)`）。不得写 `outline: none` 而不给
  可见替代；输入框的键盘焦点环同样走这套令牌。
- 动效：`--dur-fast`(120ms) / `--dur-base`(220ms) / `--dur-slow`(420ms) / `--ease-out`；
  `prefers-reduced-motion` 下所有时长归零。

## 七、3D 工厂场景

[factory-scene.tsx](../apps/uig/src/components/canvas/factory/factory-scene.tsx) 的线性雾区间必须
覆盖相机到场景的距离：相机退到约 251u 后，雾起点（`360`）必须大于该距离，否则地板、体素办公室与
外围街区会被涂成底色，只剩自发光线条。基础设施档的取景系数（`0.92`）与相机聚焦距离（`240u`）
同样在注释里写明理由——改相机就要同时核雾与取景。

## 八、守卫与验证

```text
node --test --test-isolation=none tests/uig-design-system.test.ts
```

守卫拦截：字面颜色回写、非令牌字号、小于 11px、新增断点、散落 z-index、裸 `outline:none`、
`backdrop-filter`、门禁同色契约破坏、页边令牌漂移。CSS 之外的两条微字来源也一并拦住：SVG 的 `fontSize`
是 viewBox 单位（`fontSize="3.5"` 在 34px 小人上只有约 2.6 CSS px，Wave B 因此把体素小人工牌短码
移进 `aria-label`），Tailwind 的 `text-[Npx]` 绕过样式表（命令面板曾留一个 `text-[10px]`）。
运行期表现（真实计算色、渲染出的 DOM 字号、1920 对齐、3D 场景可见度）由人工截图复核与
[tests/browser.e2e.ts](../tests/browser.e2e.ts) 覆盖。
