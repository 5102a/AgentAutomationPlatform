# 设计系统视觉证据矩阵（KR3.3）

本工具为 [Stagehand 扩展面板](../../mcp/browser_task/stagehand-extension/pair.html) 生成 KR3.3 要求的固定配置视觉证据矩阵：**3 面板 × 3 宽度 × 2 主题 × 3 轮 = 54 张截图**。脚本只依赖 Node 内置模块与系统 Chrome/Edge，不调用模型、不访问外网、不加载真实扩展 worker，也不产生真实外部副作用；设计系统契约见 [design-system-aap.md](../design-system-aap.md)，既有 12 状态 QA 见 [design-system-qa.md](design-system-qa.md)。

冻结基线提交：`41f9df17a51e49366d2b210c03dbbd447fe50fd6`（分支 `5102a/aap-kr33-visual-matrix-01`，工作树干净）。

## 1. 固定矩阵配置

| 维度 | 固定值 |
| --- | --- |
| 面板 | `headers`（Header 配置面板）、`pair`（配对状态面板）、`import-export`（导入/导出弹窗面板） |
| 宽度 / 高度 | `1440×900`、`1180×820`、`390×844`，固定 `deviceScaleFactor=1`、`mobile=false` |
| 主题 | `dark`（Spatial Dark）、`light`（Porcelain Light），通过 CDP `Emulation.setEmulatedMedia` 设置 `prefers-color-scheme` |
| 轮次 | `1`、`2`、`3`；每轮每个状态从 `about:blank` 重新导航并重复全部操作 |
| 动效 | `prefers-reduced-motion: reduce`，断言 `--motion-fast: 0ms` 与 `--motion-base: 0ms` |
| 夹具 | 既有 `populated` `chrome.runtime` 合成夹具（5 条请求头 / 4 个 Profile / 配对状态），夹具脚本 sha256 写入报告 |
| 种子 | 无随机数（`seed.kind = "none"`、`value = 0`），页面无墙钟相关渲染内容 |
| 截图 | `Page.captureScreenshot`（PNG，`fromSurface: true`），写盘后复算尺寸与 sha256 |

面板对应关系与操作（每轮均通过真实 CDP 输入复验）：

| 面板 | 操作与断言状态 |
| --- | --- |
| `headers` | 默认 Header Tab 激活、`#tab-headers` 可见、`#tab-pair` 隐藏、5 行请求头、Profile 标签 `ppe-checkout-long-profile-name` |
| `pair` | CDP 鼠标点击 `#tab-btn-pair`，`aria-selected=true`、`#tab-pair` 可见、`#overview li` 5 项、状态 `fixture-ready: paired default` |
| `import-export` | CDP 鼠标点击 `#btn-header-io` 打开 `#modal-io`（焦点自动进入 `#import-text`），`Input.insertText` 输入 `x-tt-env: ppe_demo` / `authorization: Bearer demo-token-12345` / `x-use-ppe: 1`，断言导入预览 3 项、敏感头告警可见、反馈含“已选 3 条” |

## 2. 隔离与运行方式

- 真实 Chrome/Edge 以 `--headless=new` 启动，使用仓库外全新临时 `--user-data-dir`（`windowsHide: true`），通过 `--remote-debugging-port=0` 连接 CDP；脚本结束关闭浏览器、删除临时 profile 并关闭 HTTP server。
- 仅启动绑定 `127.0.0.1:0` 的本地静态服务挂载 `mcp/browser_task/stagehand-extension/`；浏览器附带 `--host-resolver-rules=MAP * ~NOTFOUND, EXCLUDE 127.0.0.1, EXCLUDE localhost` 与 `--disable-extensions`，并审计 `Network.requestWillBeSent`，出现非回环请求即失败。
- 通过 `Page.addScriptToEvaluateOnNewDocument` 注入只读 `chrome.runtime` fixture；不加载真实扩展、不写入扩展配置。
- 复用 `scripts/okr-panel-perf-baseline.mjs` 的隔离 Chrome、回环静态服务、CDP 客户端与清理链（`okr-panel-perf-baseline.mjs` 仅新增导出与可选 `windowSize` 参数，默认 `420,590` 保持原有面板性能基线不变）。
- 每张截图前先用与目标相反的主题加载页面，再切换到目标主题并断言背景色/`color-scheme` 生效，复验主题切换操作；截图前将鼠标移出控件，避免悬停态污染。

## 3. 视觉、令牌与一致性门禁（任一失败退出码 `1`）

- **固定计划**：54 张捕获的 ID/顺序/面板/视口/主题/轮次与 `buildMatrixPlan()` 完全一致；缺失、重复、多余、错位均失败。
- **设计令牌**：运行前执行 `verifyDesignTokens`（`design-tokens.json` ↔ `tokens.css` 等），0 违规；页面运行时断言暗/亮主题底色分别等于令牌 `#0a0e17` / `#f3f6fb`，`--bg`/`--fg`/`--muted`/`--accent`/`--accent-cyan`/`--warn`/`--danger`、三档字重与三组字体栈与 `design-tokens.json` 一致，`--popup-width: 420px`。
- **图像与同状态对比**：PNG 签名/IHDR 尺寸等于视口尺寸；写盘后从磁盘复读并复算字节数、sha256 与尺寸；同一 `(面板, 宽度, 主题)` 的 3 轮截图 sha256 必须完全一致（18 组）；同一 `(面板, 宽度, 轮次)` 的暗/亮主题 sha256 必须不同（27 组）。
- **可访问性**：可见非豁免文本对比度违规 0（正文 4.5:1、大字 3:1，禁用/半透明元素按 WCAG 豁免）；可见元素字重 `>=700` 违规 0；可见交互控件可访问名称缺失 0。
- **几何**：水平溢出必须满足 `0 <= horizontalOverflowPx <= max(0, --popup-width - 视口宽)`（即 1440/1180 必须为 0，390 允许令牌推导的固定宽度上界 30px 并记入 `knownFindings`）；`import-export` 弹窗矩形必须完全落在视口内。
- **遥测**：控制台错误、页面异常、失败请求、HTTP `>=400`、日志错误、非回环网络请求均为 0。
- **清理与提交**：浏览器退出、残留进程 0、HTTP server 关闭、临时 profile 删除、清理错误 0；`commit.dirty` 必须为 `false`。

退出码：`0` 全部门禁通过；`1` 任一捕获/断言/令牌/一致性/遥测/清理/固定提交门禁失败；`2` 命令行参数错误。报告包含 `schema`（`aap.okr.design-system-visual-matrix.v1`）、固定提交/配置/夹具与资源 sha256、浏览器与 Node 版本、起止时间与耗时、逐图 sha256/像素/几何/令牌/可访问性记录、对比表、已知缺口、局限、`failures` 与 `exitCode`。

## 4. 复现命令

```powershell
node scripts/okr-design-system-visual-matrix.mjs `
  --out <evidenceDir>/report.json `
  --screenshots <evidenceDir>/screenshots
```

`<evidenceDir>` 位于仓库外 OKR 证据目录（本次为 `okr-evidence/design-system-visual-matrix-41f9df1/`）。可选参数：`--browser <chrome或edge路径>`、`--timeout-ms <ms>`（默认 20000）、`--help`；若只给 `--out`，截图目录默认派生为同目录 `<out 基名>-screenshots`。完整 JSON 打印到 stdout，并在提供 `--out` 时写入文件。

## 5. 冻结结果（提交 `41f9df17a5`）

| 项目 | 实测结果 |
| --- | --- |
| 真实退出码 / 耗时 | `0` / `15103.2ms`（报告 `generatedAt.durationMs`） |
| 捕获矩阵 | `54/54` 成功（3 面板各 18、3 宽度各 18、2 主题各 27、3 轮各 18） |
| 产物校验 | 54 张 PNG 全部落盘并复算 sha256/尺寸通过（`artifacts.verified=true`，合计 `3020436` 字节） |
| 同状态一致性 | 18/18 状态 3 轮截图字节完全一致；27/27 暗/亮主题对截图不同 |
| 设计令牌 | `verifyDesignTokens` 通过：`tokens 91`、`HTML 1`、`CSS 1`、`UI JS 3`，0 违规；运行时令牌/主题底色/字体栈/动效归零全部一致 |
| 可访问性 | 对比度违规 0、字重违规 0、未命名交互控件 0（全部 54 张） |
| 遥测 | 378 个请求全部回环（`127.0.0.1`），0 意外网络请求；控制台错误/页面异常/失败请求/HTTP≥400/日志错误均 0 |
| 清理 | 浏览器正常退出（exit code 0、未强杀）、残留进程 0、server 已关闭、临时 profile 已删除 |
| 浏览器 | `Chrome/158.0.8127.108`（`--headless=new`、`--disable-extensions`、`--remote-debugging-port=0`、`--window-size=1440,900`） |
| 可复算性 | 第二次独立运行（独立 profile 与新截图目录）退出码 `0`，54/54 截图 sha256 与字节数与首次完全一致（`diffSha=0`） |

仓库外证据（未入库）：

- 首次报告：`okr-evidence/design-system-visual-matrix-41f9df1/report.json` 与 `okr-evidence/design-system-visual-matrix-41f9df1/screenshots/`（54 张 PNG）
- 复算报告：`okr-evidence/design-system-visual-matrix-41f9df1-repro/report.json` 与 `okr-evidence/design-system-visual-matrix-41f9df1-repro/screenshots/`（54 张 PNG）

## 6. 已知缺口与局限

- **390px 固定弹窗溢出**：`--popup-width: 420px` 的既有固定宽度布局在 390px 视口产生 30px 水平溢出（`.app` 宽 420px，18 张 390 截图一致复现）。矩阵按令牌推导上界做精确 fail-closed 校验并在报告 `knownFindings` 如实记录，未隐藏；响应式布局修复属 KR1.6b 切片（尚未合入 main），合入后该溢出应归零且本矩阵门禁自动收紧（`<= 0`）。
- **合成夹具边界**：证据来自隔离无头 Chrome + 本地回环静态服务 + `chrome.runtime` 合成夹具，不是真实扩展 service worker、真实 Chrome Profile/账号或真实站点；真实扩展加载态与下拉/Toast 等 12 状态由既有 [design-system-qa.md](design-system-qa.md) 覆盖。
- **面板范围**：当前 main 的 `pair.html` 只有 Header 与配对两个 Tab 加导入/导出弹窗，因此 3 面板映射为上表三项；页面引导/标注层入口不在 main 扩展内，未纳入本矩阵。
- **未覆盖项**：桌面浏览器缩放（browser zoom）、macOS/Linux 实际渲染、真机/真实账号流程未覆盖；旧 `AAP-OKR-DS-QA-01`（`9660e52`）的 12 状态 QA 生成脚本未入库，本矩阵不复用其文件。
- **跨机器复算**：截图字节级一致依赖同版本 Chrome 与系统字体环境；报告记录完整配置、资源 sha256 与浏览器版本，跨环境复核应以像素/布局/令牌断言为准并如实披露差异。

## 7. 回归与门禁

| 命令 | 覆盖 |
| --- | --- |
| `node --test tests/okr-design-system-visual-matrix.test.mjs` | 9 项纯函数/CLI 回归：固定 54 项计划、参数解析、PNG IHDR、溢出上界、合成通过报告（含 `knownFindings`）、25 类篡改 fail-closed、跨轮/跨主题对比、汇总计数、CLI `--help`/非法参数退出码 |
| `node --test mcp/browser_task/stagehand-extension/design-system.test.mjs mcp/browser_task/stagehand-extension/panel-perf-baseline.test.mjs` | 既有设计系统静态/运行时单测与面板性能基线回归（验证 `buildChromeArgs` 默认值不变） |
| `node scripts/check-design-tokens.mjs`（及 `--self-test`） | 令牌静态校验 0 违规 / 18 类负向样例拦截 |
| `node scripts/check-docs.mjs`、`node scripts/check-harness.mjs` | 文档链接/库内路径与测试归类（新测试已登记到 `package.json` 的 `test`） |
