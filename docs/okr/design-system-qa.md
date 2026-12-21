# Chrome 扩展面板设计系统 QA 证据（AAP-OKR-DS-QA-01）

关联目标：GOAL-OKR-01 / KR1.4、KR3.3。设计系统契约见 [design-system-aap.md](../design-system-aap.md)。KR3.3 的 54 张全量视觉矩阵（3 面板 × 3 宽度 × 2 主题 × 3 轮，固定提交 `41f9df17a5`）见 [design-system-visual-matrix.md](design-system-visual-matrix.md)；本文记录 `9660e52` 修复前后的 12 状态 QA。

## 1. QA 方法与隔离措施

- 浏览器：本机 `Chrome/158.0.8127.108`（`--headless=new`，`windowsHide: true`）。
- 隔离：使用仓库外全新临时 `--user-data-dir`，未触碰用户日常 Chrome profile 或登录态；通过 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost` 禁止外网请求；测试结束自动删除临时 profile 目录。
- 双重验证：
  1. **真实未打包扩展加载**：通过 `--enable-unsafe-extension-debugging` 与 CDP `Extensions.loadUnpacked` 加载真实扩展目录，直接打开 `chrome-extension://bmkplgjdhmffemhekfojlngboolcnfaf/pair.html` 核验 manifest 版本、主题自动切换、SVG 与控制台零报错。（注：Chrome 158 品牌版忽略 `--load-extension`，改用 CDP `Extensions.loadUnpacked` 后成功加载。）
  2. **确定性状态矩阵（本地 loopback）**：本地 `127.0.0.1:0` 服务挂载 `chrome.runtime` mock，在不改动仓内文件的前提下覆盖 Spatial Dark 与 Porcelain Light 双主题 × 12 个状态（Header 默认态、下拉搜索态、重命名、总开关暂停、配对 Tab、导入预览与敏感头告警、导出 JSON、复制报错、删除确认、Toast、空配置/未配对态、焦点环与 `prefers-reduced-motion`）。

## 2. 证据路径（仓库外临时目录）

- 修复前报告与 24 张 2x 截图：`C:/Users/lc5102a/AppData/Roaming/orca/acp-temp/antigravity/run-jrfmMh/aap-ds-qa-050d8754/qa-report.json`
- 修复后复验报告与 26 张 2x 截图：`C:/Users/lc5102a/AppData/Roaming/orca/acp-temp/antigravity/run-jrfmMh/aap-ds-qa-81f110c0/qa-report.json`
  - 真实扩展加载截图：`real-ext-dark.png`、`real-ext-light.png`
  - 下拉浮层复验：`dark-02-dropdown.png`、`light-02-dropdown.png`

## 3. 发现与最小修复

保留并合并了工作区续跑前已有的对比度/ARIA 修复（Dark `--surface-elevated` 不透明度、`--accent` 加深；Light `--muted`/`--accent-cyan`/`--success` 加深；`role="listbox"` 下沉至 `#profile-menu-list`、`aria-activedescendant` 同步、模态框关闭还焦、Tab `Home`/`End`、`flex-shrink: 0`、`backdrop-filter: blur(12px)`），并在本轮真实 Chrome QA 中新发现并修复了以下 4 类缺陷：

| 类别 | 修复前实测 | 最小修复 | 修复后复验 |
| --- | --- | --- | --- |
| 下拉浮层被 `.p-body` 裁切 | `light-02-dropdown.png` 中 `#profile-menu` 在 `.residual-strip` 上沿被截断（`canary-a` 仅露半截） | `popup.css`：`.p-select-trigger` 增加 `anchor-name: --profile-trigger`，`.dd-menu` 改为 `position: fixed; position-anchor: --profile-trigger`（Chrome 125+ 原生支持，零内联样式） | `extendsPastPBodyUnclipped: true`（`menuBottom=434 > bodyBottom=407`）、`fitsInViewport: true`、`topElementAtOverlap: true` |
| 非禁用文本对比度 < 4.5:1 | Porcelain Light `--warn` 在 `--warn-soft` 上 4.42:1；`--danger` 在 `--danger-soft` 上 4.06:1；Spatial Dark `.dd-search-input::placeholder` 3.62:1 | `design-tokens.json` 与 `tokens.css` 同步将浅色 `--warn` 调为 `#92400e`、`--danger` 调为 `#b91c1c`；`popup.css` 补充 `.dd-search-input::placeholder { color: var(--muted); font-family: var(--font-sans); }` | 非禁用文本对比度问题 `9 -> 0`、placeholder 问题 `1 -> 0`（`#92400e` 6.24:1、`#b91c1c` 5.46:1） |
| 重命名退出未还焦 | `#rename-input` 按 Escape 后焦点掉回 `BODY` | `pair.js`：`closeRename({ restoreFocus })` 在 Escape/取消/保存时恢复焦点至 `#btn-rename-profile` | `renameEscapeFocus: "btn-rename-profile"` |
| 模态框缺少 Tab 焦点陷阱 | `#modal-del` 打开时连按 Tab 会跳出至背后 `#conn-jump` / `#master-toggle` / `#tab-btn-headers` | `pair.js`：新增 `activeOpenModal()` 与 `trapModalTab(e)`，按可见可聚焦元素循环锁定焦点 | 6 次 Tab 全部 `insideModal: true` |

## 4. 关键实测结论（修复后）

- 真实扩展加载：`chrome-extension://bmkplgjdhmffemhekfojlngboolcnfaf/pair.html`，版本 `v1.3.11`，自动浅/深色背景 `rgb(243, 246, 251)` / `rgb(10, 14, 23)`，10 个 `256x256` Phosphor SVG，`consoleErrors: 0`、`pageErrors: 0`、`failedRequests: 0`。
- 控件比例与字重：`#profile-trigger`/`.icon-btn`/`#btn-add-header` = `34px`，`.tab-btn`/`.chip-btn`/`.h-input`/`#btn-rename-profile` = `28px`，`.del-btn` = `24px`；字重问题 `0`（严格 400/500/600），布局溢出/挤压 `0`，图标问题 `0`。
- 键盘与无障碍：Tab roving `tabindex` + `ArrowLeft`/`ArrowRight`/`Home`/`End` 正常；下拉 `aria-expanded` / `aria-controls` / `aria-activedescendant` / 空结果 `role="presentation"` / Escape 还焦正常；CDP AXTree 无未命名交互节点（深/浅各 `0`）。
- 动效降级：`prefers-reduced-motion: reduce` 下深/浅双主题 `--motion-fast: 0ms`、`--motion-base: 0ms`、`transitionDuration: 0s`。
- 焦点环：深色 `rgba(56, 189, 248, 0.55) 0px 0px 0px 2px`，浅色 `rgba(37, 99, 235, 0.45) 0px 0px 0px 2px`；激活态 Tab 叠加保留 `--elev-tab`。

## 5. 命令与真实退出码

| 命令 | 退出码 | 耗时 | 结果 |
| --- | --- | --- | --- |
| `node scripts/check-design-tokens.mjs` | `0` | 2.0s | 91 tokens、HTML 1、CSS 1、UI JS 3，0 违规 |
| `node scripts/check-design-tokens.mjs --self-test` | `0` | 2.0s | 18/18 负向样例全部拦截 |
| `node --test mcp/browser_task/stagehand-extension/design-system.test.mjs` | `0` | 6.6s | 7/7 通过 |
| 全量扩展单测（9 个 `*.test.mjs`） | `0` | 9.5s | 65/65 通过 |
| `pnpm run verify` | `1` | 385.3s | `check:node`/`build`/`check`/`check:docs`/`check:harness` 与 `pnpm test`（40/40）全过；`test:mcp-unit` 665/667 通过，2 个非扩展用例并发下抖动失败 |
| 单独复跑 `node --test mcp/browser_task/stagehand-native.test.mjs` | `0` | 18.2s | 13/13 通过（原并发失败为 `write EPIPE`） |
| 单独复跑 `node --test mcp/shared/exoskeleton.test.mjs` | `0` | 14.9s | 27/27 通过（原并发失败为 `list_windows` 450ms 超时） |

## 6. 剩余风险与未验证项

- 仍余 30 条对比度告警全部来自 `.header-row.disabled`（`opacity: 0.52`）的禁用行文本/提示，属于有意弱化的禁用态（WCAG 豁免禁用控件，但禁用行内若含 `row-hint.err` 协议头错误提示，后续可评估仅弱化输入框而非提示语）。
- `pnpm run verify` 中两个非扩展用例在 `--test-concurrency=4` 下出现 Windows 并发时序抖动，单独复跑均通过；本次未修改 Zone A 或既有测试断言。
- 未测试 Chrome 125–136 旧版、macOS/Linux 实际渲染及用户真实弹窗尺寸（受本机 Windows 环境限制）；未执行 `aap update` 本机热切或远端 push/merge。
