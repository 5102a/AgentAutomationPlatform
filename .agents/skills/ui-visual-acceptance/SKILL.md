---
name: ui-visual-acceptance
description: 新增或改动 UIG 可视化与界面布局时加载，固化意图挖掘、方案期原型看图确认、几何空间自动审计与实拍终验四步门禁。
---

# 界面意图确认与视觉验收（ui-visual-acceptance）

## 触发条件

- 新增或重构 UIG 视图、可视化画布（2.5D 办公室、拓扑图、任务 DAG、大盘）、壳层导航或 HUD 布局。
- 需要解决信息密度、有效画布占比、节点/文字重叠、换行排版或视觉质感问题。

纯后端 API、数据库迁移或命令行改动不要走本 Skill。

## 权威源码入口

| 事项 | 权威入口 |
| --- | --- |
| UIG 入口与壳层 | [工作台入口](../../../apps/uig/src/main.tsx)、[顶栏](../../../apps/uig/src/components/shell/top-bar.tsx)、[全局样式](../../../apps/uig/src/styles/app.css) |
| 设计令牌与静态守卫 | [设计令牌](../../../apps/uig/src/styles/tokens.css)、[设计系统静态测试](../../../tests/uig-design-system.test.ts) |
| 2.5D 拟人组织办公室 | [固定俯视 2.5D 画布](../../../apps/uig/src/components/canvas/factory/isometric-office.tsx)、[工厂容器](../../../apps/uig/src/components/canvas/factory/factory-screen.tsx)、[工厂 HUD](../../../apps/uig/src/components/canvas/factory/factory-hud.tsx)、[工厂样式](../../../apps/uig/src/styles/factory.css) |
| 架构拓扑与任务 DAG | [拓扑视图](../../../apps/uig/src/components/canvas/topology/topology-screen.tsx)、[拓扑模型](../../../apps/uig/src/components/canvas/topology/model.ts)、[拓扑排布](../../../apps/uig/src/components/canvas/topology/layout.ts)、[拓扑样式](../../../apps/uig/src/styles/topology.css) |
| 确定性布局空间门禁 | [UI 布局自动审计](../../../scripts/check-ui-layout.mjs) |
| 端到端浏览器回归 | [浏览器验收测试](../../../tests/browser.e2e.ts) |

## 四步硬门禁 SOP

### 第 1 步：意图挖掘与契约卡（先于任何方案）

在开始设计或改代码前，必须从用户字面诉求反推**真实意图**并产出极简契约卡请用户确认：

1. **真实问题**：这个界面最终帮用户 3 秒内看懂或完成什么决策？
2. **心智模型与语义映射**：画面元素表达的是什么业务实体（例如固定流程阶段/拟人组织职责 vs 历史任务清单），是否语义清晰、不混淆？
3. **负向交互边界（明确不做）**：哪些交互反而有害或多余（例如不需要 3D 旋转/翻转、状态不在多处重复展示、次要细节默认收进抽屉）？
4. **空间与清晰度预算**：有效内容面积占比目标、顶栏与侧栏最大占用像素、零锯齿与文字间距/换行要求。

### 第 2 步：方案期先出可交互原型看图确认

- 凡涉及布局调整、可视化重做或视觉体系变更，**必须先产出高保真、可交互的 HTML 原型稿**供用户直接“看图”确认（优先内联渲染或独立离线原型，文字说明精简至几行）。
- 原型稿自身在呈给用户前必须先做一次自检截图，确认零遮挡、零穿模、零重叠。
- **未经用户看图拍板，不得直接大规模改写生产代码**。

### 第 3 步：实现与确定性几何空间自动审计

按用户确认的原型落生产代码，严格遵守 UIG 依赖红线与 12 项设计系统静态守卫，并运行确定性布局自动审计：

- **有效画布面积**：`1440×900` 下主内容画布占视口面积 `>= 72%`（抽屉收起态 `>= 82%`）。
- **单行顶栏与零横向溢出**：顶栏高度 `<= 52px`，全页 `scrollWidth <= clientWidth`。
- **超清 HiDPI 渲染**：2.5D Canvas 实际像素宽高 `>= 2×` CSS 尺寸，拒绝低清模糊与锯齿。
- **元素与文字零重叠、自然换行**：
  - 2.5D 胶囊名牌之间、名牌与 HUD 之间两两零重叠；
  - 拓扑与任务 DAG 卡片两两零重叠、卡片内容不撑爆溢出（`scrollHeight <= clientHeight + 2` 且 `scrollWidth <= clientWidth + 2`）；
  - 卡片与抽屉内的长标题允许合理换行（`overflow-wrap: anywhere` / 2 行截断），留足行高与间距。
- **零运行期错误**：零未预期 `console.error` 与 `pageerror`。

### 第 4 步：真实浏览器实拍终验

- 在 `1440×900` 下真实访问本机回环地址 `http://127.0.0.1:8786`（不可用 `localhost`），逐张核对：
  1. 2.5D 拟人组织办公室（抽屉收起满屏态 + 抽屉展开态 + 聚焦成员态）；
  2. 全局系统架构拓扑；
  3. 单任务团队 DAG。
- 发现任何文字截断异常、卡片重影、边标签压字或胶囊重叠，先修复再交付。

## 验证命令

```text
pnpm build
pnpm check
node --test tests/uig-design-system.test.ts
node scripts/check-ui-layout.mjs --url http://127.0.0.1:8786
pnpm check:docs
pnpm check:harness
```

## 禁止事项与边界红线

- 不得跳过意图确认与原型看图直接推倒重做复杂界面。
- 不得在 `apps/uig/src/` 下绕过 `@aap/sdk` 直接请求或导入服务端源码。
- 不得在 `tokens.css` 之外的 5 份页面 CSS 中写任何 `#hex`/`rgb()`/`rgba()`/`hsl()` 字面色或 `backdrop-filter`，字号不得低于 `11px`（含 TSX）。
- 不得用虚构数据充数：某流程阶段当前无运行任务时，如实标「待命」或空态，不伪造活跃进度。
