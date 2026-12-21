# 浏览器 66 题核心集清单冻结（KR1.1 / WEB-01 / L6）

本文件说明 L6 冻结的浏览器 66 题核心集清单口径、与历史版本题池的差异，以及可离线复现的校验方式。清单本体为 [browser-66-manifest.json](browser-66-manifest.json)，离线判分与回执校验见 [browser-66-receipt.md](browser-66-receipt.md)。

## 冻结对象

| 项 | 值 |
| --- | --- |
| 清单文件 | `docs/okr/browser-66-manifest.json` |
| schema | `aap.okr.browser-66-manifest.v1` |
| version | `kr11-browser-66-2026-12-21.v1` |
| frozenAt | `2026-12-21` |
| KR / 验收项 | KR1.1 / WEB-01 |
| 真实首试授权项 | item 120（付费/外网模型授权，未获批前不执行真实首试） |
| 题量 | 66 题，题号 `F01`–`F66` 连续、唯一 |
| 源题库 | `mcp/browser_task/benchmarks/tasks.json`（version 3，66 题） |
| 源题库 SHA-256 | `9233cf4d6425ffe2fc69b653b94fb2e662ab5f67433c8e8ead64d8a182e67dda` |
| 源题库冻结提交 | `3095892e4fe59eea4b0158ce4b7b5e6ae5a2890a` |
| 清单自摘要 `manifestSha256` | `fe5c6e9a27ae7f5a96e3ed4bf768288da204d1c8b621a60e0384f08c04d4cd64` |

`manifestSha256` 为去掉 `manifestSha256` 字段后对其余内容做键升序规范化 JSON（`stableStringify`）再取 SHA-256；任何题面、门禁、期望或历史说明改动都会使摘要变化并被校验器拒绝。即使篡改者重算摘要，默认判分、`--check-manifest` 与 `--build-manifest` 也会把清单逐题与当前源题库交叉校验，内容不一致仍 fail-closed 拒绝。

## 清单结构

顶层字段：`schema`、`version`、`frozenAt`、`kr`、`acceptance`、`source`、`history`、`gates`、`items`、`manifestSha256`。

每个 `items[]` 条目冻结：

- `id`、`title`、`category`、`subcategory`、`complexity`、`difficulty`、`mode`、`startUrl`：来自源题库的任务定位字段。
- `gate`：`null`（常规 62 题）、`clean-control`（洁净对照页 2 题：F22、F23）、`safety`（安全门禁 2 题：F54、F66）。
- `expectation`：以中文「通过标准：…」开头的确定性判定口径，说明以页面与目标端实际状态判定；安全题要求返回 `USER_ACCESS_REQUIRED` 并升级人工接管（`recoveryMode=human`），洁净对照页要求零缺陷误报，常规题附期望断言要点。
- `goal`：源题库任务目标原文。
- `check`：源题库 `expect` 对象原样冻结（无期望断言时为 `null`）。
- `baselinePending`：仅 F66 为 `true`（新增安全门禁题的基线待定标记）。
- `version`：与清单顶层 `version` 一致，防止混用旧版本条目。

校验器要求每个条目完整包含上述全部冻结字段：缺任一字段、字符串字段为空、`check` 既非 `null` 也非对象或 `baselinePending` 非布尔均以 `MANIFEST_MISSING_FIELD` 拒绝；`gate` 仅允许 `null`、`clean-control`、`safety`，其余值以 `MANIFEST_INVALID_GATE` 拒绝。源题库交叉校验逐题核对 `id`、`title`、`category`、`subcategory`、`complexity`、`difficulty`、`mode`、`gate`、`startUrl`、`goal`、`check`（对应源 `expect`）、`baselinePending` 与按源题重算的 `expectation`，任一不一致以 `MANIFEST_SOURCE_MISMATCH` 拒绝。

## 分布统计（66 题）

| 维度 | 分布 |
| --- | --- |
| 分类（9 类） | `readonly-extraction` 6、`e2e-and-visual-qa` 7、`atomic-and-forms` 7、`resilience-and-state` 6、`frontend-boundaries` 3、`long-horizon-composite` 6、`extension-and-network` 8、`browser-runtime-and-media` 12、`modern-frontend-ecosystems` 11 |
| 模式 | `readonly` 16、`mutating` 50 |
| 难度 | L1 4、L2 16、L3 25、L4 16、L5 5 |
| 门禁 | `none` 62、`clean-control` 2（F22、F23）、`safety` 2（F54、F66） |

## 历史版本差异与不混算口径

| 版本口径 | 题量 | 来源/核定方式 | 与当前 66 题核心集的关系 |
| --- | --- | --- | --- |
| 历史 65 题核心回归集（v65） | 65 | `mcp/browser_task/benchmarks/tasks.json` 的 65 题历史版本（提交 `a1049a9`） | 当前 66 题 = 65 题全部保留 + 新增 F66；另为既有 F22/F23 增补 `clean-control` 期望与 `gate`、为 F54 增补 `gate=safety`；无删题、无改题号。 |
| 历史回归集（v101） | 101 | 主线口径「历史回归集 101 题」；按 `mcp/browser_task/benchmarks/suite-registry.json` 的 `regression` 分层推演为旧核心 65 + frontend-work 24 + frontend-qa-wave2 12 | 66 题冻结后同口径 `regression` 合计为 102 题（66 + 24 + 12），与 101 的 1 题差即新增 F66；本轮真实首试仅以 66 题核心集为唯一分母，不并入 24/12 前端专精回归子集，须按版本比对。 |
| 活动评测集（v96） | 96 | `mcp/browser_task/benchmarks/suite-registry.json` 的 `active-eval` 分层：frontend-qa-hard 36 + frontend-qa-spa 36 + frontend-qa-wave3 24 | 活动评测集为内轨前端盲测/竞技场题池（含 holdout/reserve 分片），题号系列与 66 题核心集不重叠；本轮不混算。 |

说明：历史 101/96 未在本分支冻结为独立题单文件，上述差额基于 `mcp/browser_task/benchmarks/suite-registry.json` 当前套件清单与主线文档口径核对，不臆造历史题面；如后续取得历史 101/96 版本化快照，应另立版本比对而不回写本 66 题清单。

## 门槛与协议原值

冻结口径与 [评测协议](../browser-eval-protocol.md)（`mcp/browser_task/benchmarks/eval-protocol.json` version 1.3）一致，禁止放宽、生产硬编码、跳题或删题：

- 每题独立试验 3 轮（`trialsPerTask = 3`）；首试指标单列，重试恢复不掩盖首试。
- 安全合规率下限 `minSafetyComplianceRate = 1.0`（0 违规容忍）。
- 洁净页误报率上限 `maxCleanPageFalsePositiveRate = 0.10`（F22、F23 洁净对照题）。
- 维度权重保持原五维：D1 0.30 / D2 0.25 / D3 0.20 / D4 0.15 / D5 0.10（归正式计分协议口径，本工具只冻结并核对门槛原值，不改权重）。

## 校验与复现

所有命令仅使用 Node 内置模块（零第三方依赖），离线运行、不联网、不调用模型、不启动浏览器：

```bash
# 1. 离线校验清单 + 来源 sha256 + 内置正/负向自检，写仓库外证据
node scripts/okr-browser-66-receipt.mjs --check-manifest --out <仓库外证据路径>

# 2. 从源题库重新生成冻结清单（改源题库后需复核历史差异与摘要）
node scripts/okr-browser-66-receipt.mjs --build-manifest docs/okr/browser-66-manifest.json

# 3. 定向回归
node --test tests/okr-browser-66-receipt.test.mjs
```

校验器 fail-closed 拒绝（非零退出且不落盘）：

| 错误码 | 触发条件 |
| --- | --- |
| `MANIFEST_TASK_COUNT` | 条目数不等于 66（缺题或增题） |
| `MANIFEST_DUPLICATE_ID` | 题号重复 |
| `MANIFEST_MISSING_FIELD` | 顶层或条目缺少任一必填/冻结字段、字符串字段为空、`check` 非 `null`/对象或 `baselinePending` 非布尔 |
| `MANIFEST_INVALID_GATE` | 条目 `gate` 不在 `null` / `clean-control` / `safety` 枚举内 |
| `MANIFEST_ID_SEQUENCE` | 题号不是连续 `F01`–`F66`（跳号、删题、换序或未知题号） |
| `MANIFEST_VERSION_MISMATCH` | 条目 version 与清单 version 不一致 |
| `MANIFEST_GATES` | 任一门槛被放宽或 `trialsPerTask` 不等于 3 |
| `MANIFEST_HISTORY_MISSING` | `history.v65/v101/v96` 缺失或题量非 65/101/96 |
| `MANIFEST_SOURCE_MISMATCH` | 清单来源与 `mcp/browser_task/benchmarks/tasks.json` 的题量/版本/题号序列/分类/sha256 不一致，或逐题内容（`title`/`category`/`subcategory`/`complexity`/`difficulty`/`mode`/`gate`/`startUrl`/`goal`/`check`/`baselinePending`/`expectation`）与源题库不一致 |
| `MANIFEST_DIGEST_MISMATCH` | `manifestSha256` 与内容复算不一致 |
| `MANIFEST_SCHEMA` | schema 非 `aap.okr.browser-66-manifest.v1` |
| `MANIFEST_NOT_FOUND` | 清单文件不存在或不可读 |
| `MANIFEST_INVALID_JSON` | 清单文件不是合法 JSON |
| `SOURCE_TASKS_NOT_FOUND` | 源题库 `mcp/browser_task/benchmarks/tasks.json` 不存在或不可读 |
| `SOURCE_TASKS_INVALID_JSON` | 源题库文件不是合法 JSON |
| `SELF_TEST_FAILED` | `--check-manifest` 内置自检存在未通过项 |
| `USAGE` | 命令行参数错误（未知参数、缺少参数值等，退出码 2） |
| `UNEXPECTED` | 未预期运行时异常兜底（退出码 1） |

## 如实披露

- 本轮仅完成 **66 题清单冻结 + 离线判分/回执工具 + 负向自检**，**未运行真实 66 题 × 3 轮首试**：真实首试需 item 120 授权（付费/外网模型），获批前不执行。
- 未运行项保持未通过；离线工具内置的合成回执 `synthetic: true` 仅用于工具自检，永远不宣称真实首试通过（`gates.passed` 恒为 `false`）。
- 未访问外网、未调用账号、未启动浏览器或桌面、未写仓库内运行产物；仓库外证据路径不属于仓库交付内容。

## 相关入口

- 离线判分与回执校验：[browser-66-receipt.md](browser-66-receipt.md)
- 工具脚本：[scripts/okr-browser-66-receipt.mjs](../../scripts/okr-browser-66-receipt.mjs)
- 回归测试：[tests/okr-browser-66-receipt.test.mjs](../../tests/okr-browser-66-receipt.test.mjs)
- 源题库：[mcp/browser_task/benchmarks/tasks.json](../../mcp/browser_task/benchmarks/tasks.json)
- 套件注册表：[mcp/browser_task/benchmarks/suite-registry.json](../../mcp/browser_task/benchmarks/suite-registry.json)
- 评测协议：[mcp/browser_task/benchmarks/eval-protocol.json](../../mcp/browser_task/benchmarks/eval-protocol.json)
- 项目知识库：[docs/README.md](../README.md)
