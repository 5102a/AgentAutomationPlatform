# AAP 主线 OKR 执行收尾（2026-12-22）

本文件是 `AAP-MAINLINE-20261220`（16 条 KR / 26 项产品验收，见 [主线 OKR 与验收标准](../AAP-MAINLINE-20261220.md)）在 2026-12-22 的阶段收尾状态登记：逐项列出已合入的离线/合成/隔离基线证据、真实未达标与未验证项、pending_user 与残余风险。基线提交为 `origin/main` `5ef700b301f2cd569a5b641a5e4e8a008e16c185`。

## 0. 结论摘要与口径

- **26 项产品验收真实通过 0/26**。冻结追踪状态（[验收追踪状态](acceptance-trace-state.json)，2026-12-21）中全部 26 项 `status=not_passed`、首次通过 0/26、`targetVerification` 0/26；`runMode` 为 `not_run` 3 项（WEB-01、DESK-02、DESK-03）、`synthetic` 3 项（DESK-01、DESK-04、DESK-05）、`offline` 20 项、`real` 0 项；`authorization=pending` 15 项（SDK-01、SDK-05、WEB-01、DESK-01、DESK-02、DESK-03、LIVE-01..05、REMOTE-01..04）。
- 本阶段交付物绝大多数是**离线合成、回环夹具、隔离 headless Chrome 与仓库内真实模块 + 临时目录**的确定性基线；它们补齐了工具、口径与可复算证据，但**不等于**真实浏览器登录态、真实扩展发布态、真实桌面/真机、真实账号、外网或真实模型链路的验收通过。
- **KR2.3 正式 60m Hub 空闲基线状态为 pending/未达标**：2026-12-21 与 2026-12-22 两个安静窗口均未启动、未写证据、不可冻结，item 115 保持 Waiting/pending（见 §4.2）。
- 各 KR 状态标签：**离线/合成基线已交付**（只代表离线证据）、**部分（离线）**、**未达标/待运行**、**pending_user**。

## 1. 16 条 KR 逐项状态

| KR | 验收项 | 当前状态 | 已完成证据（仓内） | 未达标 / 未验证 / 待授权 |
| --- | --- | --- | --- | --- |
| KR1.1 浏览器核心任务成功率 | WEB-01 | **pending_user / 未运行** | 66 题核心集冻结清单与离线判分/回执校验：[browser-66-manifest.md](browser-66-manifest.md)、[browser-66-manifest.json](browser-66-manifest.json)、[browser-66-receipt.md](browser-66-receipt.md)、`scripts/okr-browser-66-receipt.mjs`、`tests/okr-browser-66-receipt.test.mjs` | 真实 66 题 × 3 轮首试未运行；依赖 item 120 付费/外网模型授权。 |
| KR1.2 业务场景自动化成功率 | WEB-07 | 离线/合成基线已交付 | 15×10 真实 Chrome 本地测试页零模型回放 150 次通过：[recipe-real-browser-baseline.md](recipe-real-browser-baseline.md)、`scripts/okr-recipe-real-baseline.mjs`、`tests/okr-recipe-real-baseline.test.ts`；漂移/回执账本回归 `mcp/browser_task/browser-recipe-drift-reentry.test.mjs`；L7 业务场景回放离线基线（PR #79）：[business-replay-baseline.md](business-replay-baseline.md)、`scripts/okr-business-replay-baseline.mjs`、`tests/okr-business-replay-baseline.test.mjs` | 真实站点/登录态/真实业务后端的上传与提交未验证；30 次 `pnpm run verify` 复测未做（见 KR3.4）。 |
| KR1.3 原生桌面效果与跨平台覆盖 | DESK-01..05 | 部分（离线/合成）；DESK-02/03 pending_user | 后台零干扰与安全合成基线、65 题离线映射：[computer-use-task-map.md](computer-use-task-map.md)、`scripts/okr-cu-task-map.mjs`、`tests/okr-cu-task-map.test.mjs`；L3 运行时资源/租约无泄漏：[runtime-leak-baseline.md](runtime-leak-baseline.md)；入口延迟与恢复：[entry-latency-baseline.md](entry-latency-baseline.md)、[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md) | 真实 Windows 桌面/UIA/物理输入/剪贴板未验（item 121，HOST-SAFE-01）；真实 Mac 干净安装/授权/撤权/重连与 Windows+Mac 真机 65 题逐例对照未运行；真实 UIA/像素画布/虚拟光标叠加层、前台受限应用与人工接管未验。 |
| KR1.4 浏览器标注原位复验 | WEB-03 | 离线/合成基线已交付 | 标注复验 16 状态回归 `mcp/browser_task/web03-annotation-recheck.test.mjs`；L8 高缩放/弹窗/移动视口 9 状态（PR #82）：[web03-viewport-recheck.md](web03-viewport-recheck.md)、`mcp/browser_task/web03-viewport-fixtures.mjs`、`mcp/browser_task/web03-viewport-recheck.test.mjs`、`mcp/browser_task/review-audit.mjs`、[web-review.md](../web-review.md) | 真实配对扩展 E2E 未重跑；真实原生系统弹窗、真机移动/软键盘与真实高 DPI 渲染未验证。 |
| KR1.5 SDK 公共入口 | SDK-01..05 | 部分（离线/合成）；SDK-01/05 pending_user | SDK 实现与回归 `sdk/index.mjs`、`sdk/synthetic-driver.mjs`、[sdk.md](../sdk.md)、`tests/sdk.test.mjs`；SDK-04/05 兼容基线：[sdk-compat-baseline.md](sdk-compat-baseline.md)、`sdk/compat/compat.mjs`、`sdk/compat/contract-v1.json`、`sdk/compat/contract-v2-breaking.json`、`sdk/compat/legacy-caller-v1.mjs`、`sdk/compat/ad-adapter-sample-v1.mjs`；离线安装/升级/回滚样例 `examples/sdk-install/app.mjs`、`scripts/okr-sdk-install-sample.mjs`、`tests/okr-sdk-install-sample.test.mjs`；L5 账本/权限：[ledger-new-entry-baseline.md](ledger-new-entry-baseline.md)；L2 恢复：[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md) | 真实发布通道安装/升级/回滚/热切未实测；真实驱动下 SDK/CLI/MCP 一致性、目标隔离、发布通道中断重试未验证。 |
| KR1.6 浏览器能力与稳定性 | WEB-02/04/05/06 | 部分（离线/隔离 headless） | WEB-02/WEB-06 布局与 Mock 矩阵：[web-layout-mock-evidence.md](web-layout-mock-evidence.md)、`scripts/okr-panel-layout-baseline.mjs`；WEB-04/05 真实 headless 双 Profile E2E（加载仓库真实扩展 worker 与 DNR 会话规则、loopback 垫片）：[profile-isolation-e2e.md](profile-isolation-e2e.md)、`scripts/okr-profile-isolation-e2e.mjs`、`tests/okr-profile-isolation-e2e.test.mjs`、`mcp/browser_task/profile-header-isolation.test.mjs`；L9 多泳道联动原位复验 E2E（PR #84）：[multilane-recheck-e2e.md](multilane-recheck-e2e.md)、`scripts/okr-multilane-recheck-e2e.mjs`、`tests/okr-multilane-recheck-e2e.test.mjs` | 未触真实用户 Profile/账号/站点与真实测试后端；跨源/第三方域/运行时切换/provider/单条启停未测；真机移动与软键盘未验；KR2.4 的 300 次面板交互 + 60 次重连未执行。 |
| KR1.7 实时语音/文字连续控制 | LIVE-01..05 | 离线/合成基线已交付；pending_user | 状态机与语音分段装配器 `mcp/shared/live-control.mjs`、输入分类 `mcp/shared/input-router.mjs`；离线确定性基线（5 不变量 / 17 用例 17 通过）：[live-control-baseline.md](live-control-baseline.md)、`scripts/okr-live-control-baseline.mjs`、`tests/okr-live-control-baseline.test.mjs`；L10 REPL/合成流接入（PR #83）：`scripts/aap-live.mjs`、`tests/aap-live-repl.test.mjs` | 真实麦克风/STT、真实叠加层渲染与交互、真实停止延迟（离线 0ms 为合成时钟同 tick 抢占，不是真机延迟）、真实模型/STT 改口与真实 STT 分段未验证。 |
| KR1.8 远端串流适配 | REMOTE-01..04 | 离线/合成基线已交付；pending_user | 远端适配样例与离线基线（12 用例全通过 + `dualInstance` 16/16）：[remote-adapter-baseline.md](remote-adapter-baseline.md)、[remote-adapter-baseline.json](remote-adapter-baseline.json)、`examples/remote-adapter/`、`scripts/okr-remote-adapter-baseline.mjs`、`tests/okr-remote-adapter-baseline.test.mjs`、`tests/okr-remote-dual-instance.test.mjs`；L2 恢复注入与 L5 账本/权限覆盖 | 真实 AD 联调、真机串流、双设备并发、真实断网/撤权/接管未验证（需跨项目协调）。 |
| KR2.1 观察与回放延迟 | WEB-07、DESK-04、SDK-02 | 部分（离线合成） | 配方延迟基线：[recipe-latency-baseline.md](recipe-latency-baseline.md)、`scripts/okr-recipe-latency-baseline.mjs`、`mcp/shared/okr-recipe-latency-baseline.test.mjs`；入口延迟离线合成基线：[entry-latency-baseline.md](entry-latency-baseline.md)、`scripts/okr-entry-latency-baseline.mjs`、`tests/okr-entry-latency-baseline.test.mjs`；浏览器探查基线：[probe-baseline.md](probe-baseline.md)、`scripts/okr-probe-baseline.mjs`、`tests/okr-probe-baseline.test.mjs`；15×10 真实本地回放：[recipe-real-browser-baseline.md](recipe-real-browser-baseline.md) | 真实模型、真实桌面/真实浏览器冷热端到端延迟未验证；离线合成数值不是 SLA。 |
| KR2.2 首试与恢复速度 | SDK-04、DESK-05、LIVE-03、REMOTE-03 | 部分（离线合成） | 新入口恢复速度基线（7 类故障 × 10 = 70 固定分母，PR #81）：[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md)、`scripts/okr-recovery-new-entry-baseline.mjs`、`tests/okr-recovery-new-entry-baseline.test.mjs`；KR5 异常恢复基线（6 类 × 20 = 120 次）：[recovery-baseline.md](recovery-baseline.md)、`scripts/okr-recovery-baseline.mjs`、`tests/okr-recovery-baseline.test.mjs`；SDK-04 中断重试：[sdk-compat-baseline.md](sdk-compat-baseline.md) | 真实设备/真实发布通道/真实模型故障恢复耗时未验证；离线合成耗时非真机 P50/P95。 |
| KR2.3 空闲和运行时资源 | SDK-01、DESK-01、DESK-02 | **未达标（正式 60m 基线 pending）** | L3 新入口资源与租约无泄漏离线基线（13 场景，PR #77）：[runtime-leak-baseline.md](runtime-leak-baseline.md)、`scripts/okr-runtime-leak-baseline.mjs`、`tests/okr-runtime-leak-baseline.test.mjs`；工具/监督器/冻结闸门（PR #45/#56/#57/#58）：[hub-perf-baseline.md](hub-perf-baseline.md)、`scripts/okr-perf-baseline.mjs`、`scripts/okr-perf-supervisor.py`、`scripts/okr-perf-freeze-gate.mjs`、`tests/okr-perf-baseline.test.ts`；2026-12-20 正式尝试受污染未冻结（§6.4） | **正式 60m Hub 空闲基线未执行、无冻结门禁结论**：12-21 与 12-22 两窗口 preflight 均因 CommitFree < 20 GiB 未启动（见 §4.2）；item 115 保持 Waiting/pending。 |
| KR2.4 插件与交互响应 | WEB-04、WEB-05、LIVE-02、LIVE-03 | 部分（离线/隔离） | 面板交互基线（7 场景 × ≥20 样本，隔离 headless Chrome + 合成 `chrome.runtime` fixture）：[panel-perf-baseline.md](panel-perf-baseline.md)、`scripts/okr-panel-perf-baseline.mjs`；L9 多泳道 E2E（PR #84）：[multilane-recheck-e2e.md](multilane-recheck-e2e.md)；L10 实时控制 REPL（PR #83）：`tests/aap-live-repl.test.mjs` | **300 次面板交互 + 60 次重连重型基线未执行**；真实扩展 worker、真实用户设备与真实应答延迟未验证。 |
| KR3.1 Agent 端到端交付 | SDK-01、WEB-01、DESK-03、REMOTE-04 | 追踪工具已交付；真实通过 0/26 | 26 项验收追踪工具与冻结状态：[acceptance-trace-baseline.md](acceptance-trace-baseline.md)、[acceptance-trace-state.json](acceptance-trace-state.json)、[acceptance-trace-snapshot.json](acceptance-trace-snapshot.json)、`scripts/okr-acceptance-trace-baseline.mjs`、`tests/okr-acceptance-trace-baseline.test.mjs`；首次独立验收率离线基线：[agent-acceptance-baseline.md](agent-acceptance-baseline.md)、`scripts/okr-agent-acceptance-baseline.mjs`、`tests/okr-agent-acceptance-baseline.test.ts` | A0 首次独立验收率 4/20 = 20%，证据字段完整率 59/100 = 59%，全字段完整 1/20 = 5%；26 项追踪真实通过 0/26、首次通过 0/26、返工 23 项各 1 轮、证据完整率 98/130 = 75.38%、`targetVerification` 0/26；未达 Q1「证据完整率 100%」目标。 |
| KR3.2 副作用账本/权限/轨迹 | SDK-03、SDK-04、LIVE-05、REMOTE-02、REMOTE-03 | 离线/合成基线已交付 | 统一离线验收套件：[ledger-trace-baseline.md](ledger-trace-baseline.md)、`scripts/okr-ledger-trace-baseline.mjs`、`tests/okr-ledger-trace-baseline.test.mjs`；L5 新入口账本/权限/脱敏轨迹/一次性审批（6 固定场景，真实 state-kernel/SDK/trace-engine 模块 + 临时目录，PR #78）：[ledger-new-entry-baseline.md](ledger-new-entry-baseline.md)、`scripts/okr-ledger-new-entry-baseline.mjs`、`tests/okr-ledger-new-entry-baseline.test.mjs`；L7 未知写入零重放：[business-replay-baseline.md](business-replay-baseline.md) | 真实目标端账本对账、真实敏感数据脱敏轨迹回放、真实浏览器/桌面副作用守恒未验证；离线合成不代表真实业务站点通过。 |
| KR3.3 设计系统与视觉回归 | WEB-02、WEB-03、DESK-04、LIVE-02 | 离线/隔离基线已交付 | 54 张固定视觉证据矩阵（3 面板 × 3 宽度 × 2 主题 × 3 轮）：[design-system-visual-matrix.md](design-system-visual-matrix.md)、`scripts/okr-design-system-visual-matrix.mjs`、`tests/okr-design-system-visual-matrix.test.mjs`；12 状态设计系统 QA：[design-system-qa.md](design-system-qa.md)；设计契约 [design-system-aap.md](../design-system-aap.md)；L8 视口标注复验（PR #82） | 未加载真实扩展 worker（合成 `chrome.runtime` fixture），真实用户设备、真机像素与真实桌面叠加层未验证。 |
| KR3.4 构建效率与验证可靠性 | SDK-05、WEB-07、DESK-03 | 部分；L0 基线不稳定率 80% 未达标 | 本地 verify 记录/聚合工具（L13）：[local-verify-baseline.md](local-verify-baseline.md)、`scripts/okr-local-verify-ledger.mjs`、`tests/okr-local-verify-ledger.test.mjs`；H1 真实 30 次 `pnpm run verify` 基线（PR #80，见 §4.1）；L14 flake 修复（PR #85）：[verify-flake-remediation.md](verify-flake-remediation.md)、`mcp/computer_use/helper-client.mjs`、`mcp/browser_task/test/loopback-port.mjs`；CI 只读基线：[ci-baseline.md](ci-baseline.md)、`scripts/okr-ci-baseline.mjs`、`tests/okr-ci-baseline.test.mjs` | 30 次基线 6 通过 / 24 失败（运行级不稳定率 80%，exit_1）；L14 修复已合入但**尚未重跑 30 次 verify 复测**；CI 缓存命中率/节省时间在 Actions runs/jobs API 不可得，标 `unknown`。 |

## 2. 26 项产品验收逐项状态

说明：「追踪状态」取自 2026-12-21 冻结的 [acceptance-trace-state.json](acceptance-trace-state.json)（全部 `not_passed`）；「本阶段补充」列出其后合入 main 的离线/隔离证据，均不改变真实未通过结论。

| 验收项 | 主责 KR | runMode | 授权 | 追踪状态 | 本阶段补充与证据（仓内） | 未达标 / 未验证 / 下一步 |
| --- | --- | --- | --- | --- | --- | --- |
| SDK-01 | KR1.5 | offline | pending | not_passed | [ledger-new-entry-baseline.md](ledger-new-entry-baseline.md)、[runtime-leak-baseline.md](runtime-leak-baseline.md)、[entry-latency-baseline.md](entry-latency-baseline.md)、`examples/sdk-install/app.mjs`、`scripts/okr-sdk-install-sample.mjs`、`tests/okr-sdk-install-sample.test.mjs` | 真实发布通道安装/升级/回滚未实测；真实驱动与资源常驻未验证；待发布通道授权。 |
| SDK-02 | KR1.5 | offline | not_required | not_passed | `sdk/index.mjs`、`sdk/synthetic-driver.mjs`、[sdk.md](../sdk.md)、`tests/sdk.test.mjs`、[entry-latency-baseline.md](entry-latency-baseline.md) | 真实驱动下 SDK/CLI/MCP 一致性与延迟未验证。 |
| SDK-03 | KR1.5 | offline | not_required | not_passed | `sdk/index.mjs`、`sdk/synthetic-driver.mjs`、[ledger-new-entry-baseline.md](ledger-new-entry-baseline.md)（`wrongTarget` 场景） | 真实驱动目标隔离与跨绑定复用拒绝未验证。 |
| SDK-04 | KR1.5 | offline | not_required | not_passed | [sdk-compat-baseline.md](sdk-compat-baseline.md)、[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md)、[sdk.md](../sdk.md)、`tests/sdk.test.mjs` | 真实发布通道/真实驱动中断重试未验证。 |
| SDK-05 | KR1.5 | offline | pending | not_passed | [sdk-compat-baseline.md](sdk-compat-baseline.md)、`sdk/compat/compat.mjs`、`sdk/compat/contract-v1.json`、`sdk/compat/contract-v2-breaking.json`、`sdk/compat/legacy-caller-v1.mjs`、`sdk/compat/ad-adapter-sample-v1.mjs`、`tests/sdk.test.mjs` | 真实发布通道升级/回滚/热切未实测；待发布通道授权。 |
| WEB-01 | KR1.1 | not_run | pending | not_passed | [browser-66-manifest.md](browser-66-manifest.md)、[browser-66-receipt.md](browser-66-receipt.md)、`scripts/okr-browser-66-receipt.mjs`、`tests/okr-browser-66-receipt.test.mjs` | 真实 66 题 × 3 轮首试未运行；需 item 120 付费/外网模型授权。 |
| WEB-02 | KR1.6 | offline | not_required | not_passed | [web-layout-mock-evidence.md](web-layout-mock-evidence.md)、`scripts/okr-panel-layout-baseline.mjs`、[design-system-visual-matrix.md](design-system-visual-matrix.md) | 真机移动/软键盘、真实扩展未验证。 |
| WEB-03 | KR1.4 | offline | not_required | not_passed | [web03-viewport-recheck.md](web03-viewport-recheck.md)、`mcp/browser_task/web03-viewport-recheck.test.mjs`、`mcp/browser_task/review-audit.mjs`、[web-review.md](../web-review.md)（PR #82） | 真实配对扩展 E2E 未重跑；真实原生弹窗/真机移动/高 DPI 渲染未验证。 |
| WEB-04 | KR1.6 | offline | not_required | not_passed | [profile-isolation-e2e.md](profile-isolation-e2e.md)、`scripts/okr-profile-isolation-e2e.mjs`、`tests/okr-profile-isolation-e2e.test.mjs`、[multilane-recheck-e2e.md](multilane-recheck-e2e.md)（PR #84） | 真实用户 Profile/账号/站点未触；KR2.4 300 交互 + 60 重连未执行。 |
| WEB-05 | KR1.6 | offline | not_required | not_passed | [profile-isolation-e2e.md](profile-isolation-e2e.md)、`scripts/okr-profile-isolation-e2e.mjs`、`tests/okr-profile-isolation-e2e.test.mjs` | 跨源/第三方域/运行时切换/provider/单条启停未测。 |
| WEB-06 | KR1.6 | offline | not_required | not_passed | [web-layout-mock-evidence.md](web-layout-mock-evidence.md)、[multilane-recheck-e2e.md](multilane-recheck-e2e.md)、`scripts/okr-multilane-recheck-e2e.mjs`、`tests/okr-multilane-recheck-e2e.test.mjs` | 真实测试后端联调未验证。 |
| WEB-07 | KR1.2 | offline | not_required | not_passed | [business-replay-baseline.md](business-replay-baseline.md)、[recipe-real-browser-baseline.md](recipe-real-browser-baseline.md)、[recipe-latency-baseline.md](recipe-latency-baseline.md)、`scripts/okr-business-replay-baseline.mjs`、`tests/okr-business-replay-baseline.test.mjs` | 真实业务站点/登录态/上传与提交未做；30 次 verify 复测未做。 |
| DESK-01 | KR1.3 | synthetic | pending | not_passed | 后台零干扰合成 19/19、[computer-use-task-map.md](computer-use-task-map.md)、[runtime-leak-baseline.md](runtime-leak-baseline.md)、`scripts/okr-cu-task-map.mjs`、`tests/okr-cu-task-map.test.mjs` | 真实 Windows 桌面/UIA/物理输入/剪贴板未验证；需 item 121 真实桌面授权（HOST-SAFE-01）。 |
| DESK-02 | KR1.3 | not_run | pending | not_passed | —（无真实 Mac 运行） | 真实 Mac 干净安装/授权/撤权/重连未运行；需真机与授权。 |
| DESK-03 | KR1.3 | not_run | pending | not_passed | [computer-use-task-map.md](computer-use-task-map.md)、`scripts/okr-cu-task-map.mjs`、`tests/okr-cu-task-map.test.mjs` | Windows + Mac 真机 65 题逐例对照未运行；需 item 121 与 Mac 真机。 |
| DESK-04 | KR1.3 | synthetic | not_required | not_passed | [entry-latency-baseline.md](entry-latency-baseline.md)、`scripts/okr-entry-latency-baseline.mjs`、`tests/okr-entry-latency-baseline.test.mjs` | 真实 UIA/像素画布/虚拟光标叠加层未验证。 |
| DESK-05 | KR1.3 | synthetic | not_required | not_passed | [recovery-new-entry-baseline.md](recovery-new-entry-baseline.md)、`scripts/okr-recovery-new-entry-baseline.mjs`、`tests/okr-recovery-new-entry-baseline.test.mjs` | 真实前台受限应用/人工接管未验证。 |
| LIVE-01 | KR1.7 | offline | pending | not_passed | [live-control-baseline.md](live-control-baseline.md)、`scripts/okr-live-control-baseline.mjs`、`tests/okr-live-control-baseline.test.mjs`、`scripts/aap-live.mjs`、`tests/aap-live-repl.test.mjs` | 真实麦克风/STT 模式连续切换未验证。 |
| LIVE-02 | KR1.7 | offline | pending | not_passed | [live-control-baseline.md](live-control-baseline.md)、`tests/okr-live-control-baseline.test.mjs`、[design-system-visual-matrix.md](design-system-visual-matrix.md) | 真实叠加层渲染与交互未验证。 |
| LIVE-03 | KR1.7 | offline | pending | not_passed | [live-control-baseline.md](live-control-baseline.md)、`scripts/aap-live.mjs`、`tests/aap-live-repl.test.mjs`、[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md) | 真实停止/打断延迟未验证（离线 0ms 为合成时钟同 tick，不是真机延迟）。 |
| LIVE-04 | KR1.7 | offline | pending | not_passed | [live-control-baseline.md](live-control-baseline.md)、`tests/okr-live-control-baseline.test.mjs` | 真实模型/STT 改口端到端未验证。 |
| LIVE-05 | KR1.7 | offline | pending | not_passed | [live-control-baseline.md](live-control-baseline.md)、[ledger-new-entry-baseline.md](ledger-new-entry-baseline.md) | 真实 STT 分段与幂等未验证。 |
| REMOTE-01 | KR1.8 | offline | pending | not_passed | [remote-adapter-baseline.md](remote-adapter-baseline.md)、[remote-adapter-baseline.json](remote-adapter-baseline.json)、`examples/remote-adapter/`、`scripts/okr-remote-adapter-baseline.mjs`、`tests/okr-remote-adapter-baseline.test.mjs` | 真实 AD 联调/真机串流画面与坐标未验证。 |
| REMOTE-02 | KR1.8 | offline | pending | not_passed | [remote-adapter-baseline.md](remote-adapter-baseline.md)、[ledger-new-entry-baseline.md](ledger-new-entry-baseline.md)（`permissionLoss`） | 真实权限撤销/人工接管未验证。 |
| REMOTE-03 | KR1.8 | offline | pending | not_passed | [remote-adapter-baseline.md](remote-adapter-baseline.md)、[recovery-new-entry-baseline.md](recovery-new-entry-baseline.md) | 真实断网/重连与未知结果不重放未验证。 |
| REMOTE-04 | KR1.8 | offline | pending | not_passed | [remote-adapter-baseline.md](remote-adapter-baseline.md)、`tests/okr-remote-dual-instance.test.mjs` | 真实双设备/真实 AD 双实例未验证。 |

## 3. 本阶段已合入 main 的切片（2026-12-21/22）

| 切片 | 内容 | PR | 合并提交 | main CI run / 结论 |
| --- | --- | --- | --- | --- |
| L3 / KR2.3 | 新入口运行时资源与租约无泄漏离线基线 | #77 | `a58dee7` | `50838757321` / success |
| L5 / KR3.2 | 新入口账本、权限、脱敏轨迹与一次性审批离线基线 | #78 | `0871655` | `50840455659` / success |
| L7 / KR1.2 | 业务场景回放与未知写入零重放离线基线 | #79 | `566a328` | `50842053499` / success |
| H1 / KR3.1 | 验收追踪 L0 快照与状态冻结 | #80 | `c6d00c7` | `50844912685` / success |
| L2 / KR2.2 | SDK/LIVE/REMOTE 新入口恢复速度离线合成基线 | #81 | `fe387ec` | `50844180469` / success |
| L8 / KR1.4 | WEB-03 高缩放/弹窗/移动视口标注复验 | #82 | `90ff520` | `50848148715` / success |
| L10 / KR1.7 | `scripts/aap-live.mjs` REPL 与合成流接入 live-control 状态机 | #83 | `00ec8d6` | `50856834930` / success |
| L9 / KR1.6 | 多泳道联动原位复验 E2E（隔离 headless Chrome） | #84 | `b07423b` | `50857876883` / success |
| L14 / KR3.4 | verify 3 项 timing-sensitive / 环境敏感 flake 修复 | #85 | `5ef700b` | `50858950743` / success |

说明：每条均通过 required checks（Node 22、Node 24、Windows process tree and update regressions、CI Complete）后以 `--merge` 合入 main，main push CI 结论均为 success。L10 的合并由协调者代为执行；各切片合并冲突均采用并集最小消解（`package.json` 取 main 后追加本切片测试名、`docs/README.md` 取并集），已验收 tip 的切片专属文件未改写。

## 4. 未达标与未验证项

### 4.1 KR3.4 本地 `pnpm run verify` 30 次 L0 基线（未达标，修复待复测）

- 依据 [local-verify-baseline.md](local-verify-baseline.md) 与 [verify-flake-remediation.md](verify-flake-remediation.md)：2026-12-21 在基线 `00d0189d` 环境真实执行 30 次 `pnpm run verify`，结果 **6 通过 / 24 失败（运行级不稳定率 80%，失败全为 exit_1）**。
- 时长：全部样本 P50 287.3s / P95 350.8s（min 237.5s、max 353.5s、mean 290.8s）；通过样本 n=6 P50 276.7s / P95 288.4s；失败样本 n=24 P50 288.7s / P95 350.8s。
- 失败根因：`mcp/shared/exoskeleton.test.mjs` HelperClient 450ms 超时 22/30；`browser-recipe-drift-reentry.test.mjs` loopback 端口（WHATWG 禁止端口）1 次；`stagehand-native.test.mjs` paused Service Worker lane relay 1 次；run 1–2 为新 worktree 缺依赖装配问题。
- L14（PR #85）已修复 HelperClient 定时器注入与 loopback 禁止端口夹具并合入 main；**尚未重跑完整 30 次 `pnpm run verify` 复测**，因此不能宣称不稳定率已下降或 KR3.4 达标。
- [ci-baseline.md](ci-baseline.md) 的 CI 只读基线中，`cacheHitRate` / `cacheSavingsMs` 无法从 Actions runs/jobs API 获得，明确标为 `unknown`。

### 4.2 KR2.3 正式 60m Hub 空闲基线（pending / 未达标）

依据协调者 2026-12-22 转达的首席裁决，如实登记：

- **状态：pending / 未达标**。正式 60m Hub 空闲基线未执行、无冻结门禁结论；item 115 保持 Waiting/pending。不得宣称 KR2.3 通过。
- **2026-12-21 01:30 窗口**：01:31 实测 PhysFree 47.63 GB / CommitFree 13.86 GB；01:38:40 formal preflight `passed=false`（PhysFree 50.224 GiB 通过，CommitFree 18.753 GiB < 20 GiB 硬门槛），按 fail-closed 未启动监督器、未写证据文件、未改门槛。
- **2026-12-22 01:30–02:45 备用窗口**：`origin/main` `90ff520` 已含 `warm_up_cpu_counters` 修复；01:18 采样 PhysFree 45.83 GiB / CommitFree 15.08 GiB / CPU 30s 均值 20.17%；01:27:46 复采 PhysFree 46.65 GiB / CommitFree 14.92 GiB / CPU 30s 均值 14.14%；01:30 启动预检实测 PhysFree 47.27 GiB（> 15 GiB 达标）/ CommitFree 15.02 GiB（< 20 GiB 不达标）。三次采样 CommitFree 均低于硬门槛，按 fail-closed 未启动监督器、未写证据文件、未改门槛、未手动结束进程凑门槛。
- **后续启动条件**：新的安静窗口且 PhysFree > 15 GiB、CommitFree > 21 GiB（预留 1 GiB 余量），由下一阶段统一安排；不在本阶段继续安排重跑。
- 工具/监督器/闸门（PR #45/#56/#57/#58）与 2026-12-20 受污染正式尝试（[hub-perf-baseline.md](hub-perf-baseline.md) §6.4，闸门 rc=1、`eligible=false`、20 个热窗口，**不得作为正式基线**）按既有证据如实引用。

### 4.3 其它未执行 / 未验证

- **KR2.4 重型基线未执行**：300 次面板交互 + 60 次重连未做；现有 [panel-perf-baseline.md](panel-perf-baseline.md) 为 7 场景 × ≥20 样本的隔离 headless Chrome 合成基线。
- **真实浏览器/扩展边界**：[profile-isolation-e2e.md](profile-isolation-e2e.md) 与 [multilane-recheck-e2e.md](multilane-recheck-e2e.md) 在隔离 headless Chrome + 临时 Profile 中加载了仓库真实扩展 worker 与 DNR 会话规则（Native Host 为 loopback 垫片），但**未**使用真实用户 Chrome Profile、真实账号、真实登录态、真实测试后端、真实扩展发布态或外网。
- **真实设备/真机/模型**：Windows 真实桌面（item 121，HOST-SAFE-01）、Mac 真机（DESK-02/03）、真机移动与软键盘、真实麦克风/STT/叠加层（LIVE）、真实 AD 联调与真机串流（REMOTE）、真实发布通道升级/回滚/热切（SDK-01/05）、真实模型链路（含 item 120 的 Browser Use 66 题首试）均未验证。
- **验收追踪状态未随新切片刷新**：[acceptance-trace-state.json](acceptance-trace-state.json) 为 2026-12-21 冻结输入（绑定主线文档口径），L2–L14 合入后未重跑工具更新；真实通过仍为 0/26，后续需按 fail-closed 口径重跑追踪工具。

## 5. pending_user

| 事项 | 涉及验收项 | 待用户/外部决定或资源 |
| --- | --- | --- |
| Browser Use 66 题核心集真实首试（3 轮） | WEB-01（KR1.1） | item 120：付费/外网模型授权；未获批前不执行真实首试、不伪造真实回执。 |
| Windows 桌面 65 题真实基线与 Desktop AX 探查 | DESK-01、DESK-03（KR1.3） | item 121：用户本人授权真实桌面操作（HOST-SAFE-01）；另需真机时间窗。 |
| 真实 Mac 干净安装/授权/撤权/重连与双平台真机对照 | DESK-02、DESK-03（KR1.3） | Mac 真机与用户授权。 |
| 真实发布通道安装/升级/回滚/热切 | SDK-01、SDK-05（KR1.5） | 发布通道与升级授权。 |
| 真实麦克风/STT/叠加层与真实模型改口 | LIVE-01..05（KR1.7） | 设备、语音服务与模型授权。 |
| 真实 AD 联调与真机串流 | REMOTE-01..04（KR1.8） | 跨项目协调（aether-desk）与真机串流环境。 |
| 正式 60m Hub 空闲基线新安静窗口 | KR2.3（SDK-01、DESK-01、DESK-02） | 新安静窗口且 PhysFree > 15 GiB、CommitFree > 21 GiB；由下一阶段统一安排。 |

## 6. 残余风险与口径声明

- **离线不等于真实通过**：本阶段所有离线/合成/隔离证据均只证明工具、口径与确定性回归；验收追踪 fail-closed 结论为 26 项全部 `not_passed`、真实通过 0/26、`targetVerification` 0/26，不得把离线基线通过表述为产品验收通过。
- **证据位置**：大量原始证据 JSON/日志按约定保存在仓库外 Bot Home 的 okr-evidence 目录（不随仓库分发）；本文件仅引用仓内存在文件、合并提交与 GitHub Actions 结论。
- **合并与复核**：各切片验收 tip 未改写，合并冲突以并集最小消解；L8/L9/L14 的合并提交未再走异模型增量复核；L8/L9/L14 独立复核为 PASS_WITH_NOTES（非阻塞 nit），L10 有 2 个非阻塞 Minor。L10 合并由协调者代为执行。
- **计时口径**：LIVE 的 0ms 停止/改口为合成时钟同 tick；离线延迟、恢复耗时均为本机离线合成测量，不是真机端到端延迟或 SLA；KR3.4 的 30 次 verify 样本来自修复前环境。
- **KR2.3 不得宣称通过**：正式 60m Hub 空闲基线在两个窗口均未启动、无冻结结论；[hub-perf-baseline.md](hub-perf-baseline.md) 中的 2026-12-20 运行受污染，闸门 rc=1、`eligible=false`，不得作为正式基线。
- **文档计数**：部分早期 OKR 文档中的「N 份 Markdown / N 个链接」为当时实测值，不代表当前仓库计数；当前门禁计数以 `node scripts/check-docs.mjs` 与 `node scripts/check-harness.mjs` 实跑输出为准。
