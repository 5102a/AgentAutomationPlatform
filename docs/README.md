# AAP 项目知识库

[项目首页](../README.md) · [Agent 开发入口](../AGENTS.md) · [工程 Harness 与上下文地图](harness.md)

这里保存 AAP 外骨骼的现行架构、CLI/MCP 契约、能力规格与日常操作方法。

**核心定位**：AAP 是跨宿主的 **Personal Agent 物理外骨骼（Exoskeleton）**——顶层 **0 运行时依赖**、空闲态 **0 常驻后台服务**，核心由 `mcp/`（统一 Hub + Browser Use + Computer Use + 零依赖共享可靠性与四原语存储底座）与极简本机 CLI（`mcp` / `doctor` / `update` / `recipe` / `trace` / `version`）组成。Browser Use（`aap_browser_use`）与 Computer Use（`aap_computer_use`，macOS 第一优先平台）同等重要；浏览器插件（`mcp/browser_task/stagehand-extension/`，MV3 扩展）配合 Browser Use 经 Native Messaging Host 配对，把真实登录态 Chrome 标签页以 CDP 暴露给 `aap_browser_use`，未配对时可走隔离无头路径。

| 想做什么 | 从哪里开始 | 接着核对 |
| --- | --- | --- |
| 快速安装、MCP 接入与 CLI 日常运维 | [使用指南](usage-guide.md) | [CLI 命令行手册](cli.md)、[操作手册](operations.md) |
| 理解外骨骼分层、无状态/有状态边界与存储原语 | [现行架构](architecture.md) | [架构决策记录](decisions.md)、[当前路线](roadmap.md) |
| 按任务类型查模块红线与验证命令 | [工程 Harness 与上下文地图](harness.md) | [控制分区与风险路由](control-partition.md)、[Agent 工作方法](agent-workflow.md)、[源代码入口](../AGENTS.md) |
| 浏览器与桌面 MCP 能力规格与评测（Browser Use 与 Computer Use 并重，浏览器插件配合 Browser Use） | [Browser Use 能力规格](browser-use-spec.md)、[Browser Use 评测协议](browser-eval-protocol.md) | [Computer Use 能力规格](computer-use-spec.md)、[MCP 目录](../mcp/README.md) |
| 外部应用通过公共 SDK 查询能力、绑定目标、执行并读回、停止派发 | [公共 SDK](sdk.md) | 入口 [sdk/index.mjs](../sdk/index.mjs)、合成驱动 [sdk/synthetic-driver.mjs](../sdk/synthetic-driver.mjs)、回归 [tests/sdk.test.mjs](../tests/sdk.test.mjs) |
| SDK 中断/重试与版本兼容离线基线（SDK-04 / SDK-05） | [SDK 兼容基线](okr/sdk-compat-baseline.md) | 冻结契约 [sdk/compat/contract-v1.json](../sdk/compat/contract-v1.json)、旧版样例 [sdk/compat/legacy-caller-v1.mjs](../sdk/compat/legacy-caller-v1.mjs) |
| 独立项目离线安装 SDK、兼容升级、v2 提前检测与回滚样例（L12 / SDK-01、SDK-05） | [公共 SDK](sdk.md) | 调用样例 `examples/sdk-install/app.mjs`、基线工具 `scripts/okr-sdk-install-sample.mjs`、回归 `tests/okr-sdk-install-sample.test.mjs` |
| OKR 浏览器探查基线的冻结口径、fail-closed 清单与冻结数值 | [浏览器探查基线（AAP-OKR-PROBE-01 / KR4 Q1）](okr/probe-baseline.md) | 基线工具 `scripts/okr-probe-baseline.mjs`、纯函数回归 `tests/okr-probe-baseline.test.mjs` |
| AAP 端远端串流适配样例、坐标/帧/权限/接管契约与离线确定性基线（KR1.8 / REMOTE-01..04） | [远端串流适配器样例与基线](okr/remote-adapter-baseline.md) | 适配样例 `examples/remote-adapter/index.mjs`、基线工具 `scripts/okr-remote-adapter-baseline.mjs`、回归 `tests/okr-remote-adapter-baseline.test.mjs` |
| AAP 远端双独立 SDK 实例并行合成补充（KR1.8 / REMOTE-04，仍为离线合成） | [远端串流适配器样例与基线](okr/remote-adapter-baseline.md) | 双实例样例 `examples/remote-adapter/dual-instance.mjs`、回归 `tests/okr-remote-dual-instance.test.mjs` |
| macOS Computer Use 真机验收基线、指标与最小原生题集（第 2 批） | [计算机使用规格 · macOS 真机验收基线](computer-use-spec.md#macos-真机验收基线) | 夹具 `mcp/computer_use/benchmarks/macos/FixtureApp.swift`、指标基线 [metrics-baseline.json](../mcp/computer_use/benchmarks/macos/metrics-baseline.json)、题集基线 [tasks-baseline.json](../mcp/computer_use/benchmarks/macos/tasks-baseline.json) |
| 按作业类型加载仓库级 Skill | [MCP 开发与实机回归](../.agents/skills/mcp-and-benchmark/SKILL.md) | [发版与回滚](../.agents/skills/release-and-rollback/SKILL.md) |
| 插件面板交互性能基线 | [面板交互性能基线](okr/panel-perf-baseline.md) | [设计系统 QA 证据](okr/design-system-qa.md) |
| 面板布局（桌面/窄屏/移动模拟）与 Mock/CDP 错误矩阵 | [面板布局与 Mock 错误矩阵证据](okr/web-layout-mock-evidence.md) | 走查工具 `scripts/okr-panel-layout-baseline.mjs`、回归 `mcp/browser_task/stagehand-extension/panel-layout.test.mjs` |
| WEB-03 高缩放/弹窗/移动视口标注复验（离线合成口径，KR1.4 L8） | [WEB-03 视口标注复验](okr/web03-viewport-recheck.md) | 夹具 `mcp/browser_task/web03-viewport-fixtures.mjs`、回归 `mcp/browser_task/web03-viewport-recheck.test.mjs` |
| 设计系统 54 张视觉证据矩阵（KR3.3） | [设计系统视觉证据矩阵](okr/design-system-visual-matrix.md) | 矩阵工具 `scripts/okr-design-system-visual-matrix.mjs`、纯函数回归 `tests/okr-design-system-visual-matrix.test.mjs` |
| 60 分钟 Hub 空闲性能基线的运行模式、冻结口径与闸门 | [Hub 空闲性能基线](okr/hub-perf-baseline.md) | 监督器 `scripts/okr-perf-supervisor.py`、冻结闸门 `scripts/okr-perf-freeze-gate.mjs`、回归 `tests/okr-perf-baseline.test.ts` |
| KR1.1 / WEB-01 浏览器 66 题核心集冻结与离线判分/回执 | [66 题清单冻结](okr/browser-66-manifest.md)、[离线判分与回执校验](okr/browser-66-receipt.md) | 清单 `docs/okr/browser-66-manifest.json`、工具 `scripts/okr-browser-66-receipt.mjs`、回归 `tests/okr-browser-66-receipt.test.mjs` |
| 双 Chrome Profile 并发隔离与 Header 泳道真实 headless E2E | [双 Profile 隔离 E2E 基线](okr/profile-isolation-e2e.md) | 基线脚本 `scripts/okr-profile-isolation-e2e.mjs`、纯函数回归 `tests/okr-profile-isolation-e2e.test.mjs` |
| KR1.6c 多泳道联动原位复验（隔离 headless Chrome E2E） | [多泳道复验 E2E 基线](okr/multilane-recheck-e2e.md) | 基线脚本 `scripts/okr-multilane-recheck-e2e.mjs`、回归 `tests/okr-multilane-recheck-e2e.test.mjs` |
| 桌面与公共入口延迟离线基线的口径、样本与诚实边界 | [入口延迟基线](okr/entry-latency-baseline.md) | 基线工具 `scripts/okr-entry-latency-baseline.mjs`、纯函数与端到端回归 `tests/okr-entry-latency-baseline.test.mjs` |
| KR1.7 实时连续控制离线基线与 `aap live` 合成流/REPL 接入（LIVE-01..05） | [实时控制基线](okr/live-control-baseline.md) | 状态机 `mcp/shared/live-control.mjs`、REPL/合成流 `scripts/aap-live.mjs`、接入回归 `tests/aap-live-repl.test.mjs` |
| KR3.1 26 项验收逐项追踪台账与离线披露 | [26 项验收追踪基线](okr/acceptance-trace-baseline.md) | 固定快照 `docs/okr/acceptance-trace-snapshot.json`、状态输入 `docs/okr/acceptance-trace-state.json`、工具 `scripts/okr-acceptance-trace-baseline.mjs`、回归 `tests/okr-acceptance-trace-baseline.test.mjs` |
| KR3.4 本地 verify 逐次记录、断点续跑与 P50/P95 聚合工具 | [本地 verify 记录/聚合工具基线](okr/local-verify-baseline.md) | 记录器 `scripts/okr-local-verify-ledger.mjs`、回归 `tests/okr-local-verify-ledger.test.mjs` |
| KR3.2 新入口账本、权限与脱敏轨迹/一次性审批离线基线 | [新入口账本/权限/轨迹基线](okr/ledger-new-entry-baseline.md) | 基线工具 `scripts/okr-ledger-new-entry-baseline.mjs`、回归 `tests/okr-ledger-new-entry-baseline.test.mjs` |
| KR2.3 新入口运行时资源与租约无泄漏离线验证（L3） | [运行时资源与租约无泄漏基线](okr/runtime-leak-baseline.md) | 基线工具 `scripts/okr-runtime-leak-baseline.mjs`、回归 `tests/okr-runtime-leak-baseline.test.mjs` |
| KR1.2 业务场景回放与未知写入零重放（WEB-07）离线基线 | [业务场景回放基线](okr/business-replay-baseline.md) | 基线工具 `scripts/okr-business-replay-baseline.mjs`、回归 `tests/okr-business-replay-baseline.test.mjs` |
| KR2.2 新入口恢复速度离线合成基线（SDK/LIVE/REMOTE 故障注入与红线复算） | [新入口恢复速度基线](okr/recovery-new-entry-baseline.md) | 基线工具 `scripts/okr-recovery-new-entry-baseline.mjs`、回归 `tests/okr-recovery-new-entry-baseline.test.mjs` |
| KR3.4 verify 3 项 flake 根因修复（HelperClient 超时测试、loopback bad port） | [verify flake 修复记录](okr/verify-flake-remediation.md) | 测试夹具 `mcp/browser_task/test/loopback-port.mjs`、定时器注入 `mcp/computer_use/helper-client.mjs` |
| 主线 OKR 执行收尾（16 KR / 26 项验收逐项状态、未达标与 pending_user） | [主线执行收尾](okr/mainline-closeout-20261222.md) | [主线 OKR 与验收标准](AAP-MAINLINE-20261220.md) |

## 各类事实的维护位置

| 事实 | 权威来源 |
| --- | --- |
| 当前架构、无状态/有状态边界与模块入口 | [现行架构](architecture.md) 与实际源码 |
| 浏览器及桌面执行、业务审批与人机接力 | [AAP Skill](../skills/aap/SKILL.md) 与实际 MCP 工具回执 |
| 静态架构红线与验证门禁 | [工程 Harness 与上下文地图](harness.md) 与 [scripts/check-harness.mjs](../scripts/check-harness.mjs) |
| 日常热更新、体检、回滚与三端验证 | [操作手册](operations.md) 与 [CLI 命令行手册](cli.md) |

## 维护约定

- 修改对外工具、CLI 命令或共享存储模块时，同一变更同步更新 [skills/aap/SKILL.md](../skills/aap/SKILL.md)、[scripts/aap-bundle.mjs](../scripts/aap-bundle.mjs) 与对应文档。
- 交付前运行 `pnpm run check:docs` 与 `pnpm run check:harness` 确保零断链、零越界依赖、零漂移。
