# KR3.1 26 项验收逐项追踪台账基线（离线/合成追踪）

本文说明 `scripts/okr-acceptance-trace-baseline.mjs` 的固定快照来源、16 KR × 26 项验收跟踪口径、首次通过/返工/证据完整率统计、fail-closed 负向规则、复现命令与离线披露。工具仅使用 Node 内置模块，离线、确定性、只读、零外网，不接触真实桌面/Helper/浏览器用户会话/真实账号/真机，也不修改仓库文件。

## 目的与范围

主线文档 `docs/AAP-MAINLINE-20261220.md`（本地分支 `5102a/aap-mainline-docs-01` @ `f63838c`）定义了 3 个目标、16 条 KR（8 条主责 + 8 条贯穿）与 26 项产品验收。KR3.1 “Agent 端到端交付”要求每项从需求、执行、目标端验证到独立复验可追踪，并分开统计首次通过和返工。

本工具补齐“新 26 项验收逐项追踪/首次通过/返工统计”缺口：从固定快照与既有离线/合成证据状态派生 16 KR × 26 项逐项状态表、统计与 JSON 证据；缺失字段、伪通过、重复计数、快照漂移一律 fail-closed。

## 固定快照来源

| 项 | 值 |
| --- | --- |
| 源文件 | `docs/AAP-MAINLINE-20261220.md`（版本 1.0 · 2026-12-20） |
| 源提交 | `f63838cb5406c403864f75514ef098a0a27196ef`（短哈希 `f63838c`，分支 `5102a/aap-mainline-docs-01`） |
| 源文件 sha256 | `0b721cfc0f3800785ea87eb4e2f3d8182aec7fb03e76272ae679b9bdd0af1dfc` |
| 固定快照 fixture | `docs/okr/acceptance-trace-snapshot.json`（schema `aap-acceptance-trace-snapshot/v1`） |
| 追踪状态输入 | `docs/okr/acceptance-trace-state.json`（schema `aap-acceptance-trace-state/v1`） |

快照派生规则（均来自主线文档原文）：

- **16 条 KR**：`## O1/O2/O3` 三节表格逐行抽取；`顺序` 为 `P0`/`P1`/`P2` 的 8 条为主责 KR，`贯穿` 的 8 条为贯穿 KR。单条 KR 的 `items` 内重复引用 fail-closed；同一验收项被 1 条主责 KR 与多条贯穿 KR 同时引用属于合法口径，全局 26 项统计各计一次，KR 行内统计按去重后的唯一引用项计算。
- **26 项验收**：`## 四、逐项验收清单` 的 5 个分类表逐项抽取（编号、需求、怎么测、通过标准、留存证据）；按「唯一主责 KR」规则，每项恰好归属 1 条主责 KR 的 `验收项` 列，并记录引用它的贯穿 KR 列表。
- **量化要求**：`## 保留的量化要求与历史基线` 的 12 行（原 12 条 KR；1.5–1.8 四条新增产品结果无原量化行）按 KR 编号挂到对应 KR。
- **运行时校验**：脚本读取主线文档，校验 sha256、`source.commit` 完整 40 位哈希、`source.branch`、`source.bytes` 与 `snapshotId`；同时从正文解析 16 条 KR、12 行量化要求与 26 项验收表，与快照逐字段比对（含 KR 的 `items`/`criteria`/`gap`/`quantitative` 与验收项的 `howToTest`/`passCriteria`/`evidenceRequired`/`primaryKr`/`crossCuttingKrs`）。任一字段或正文不一致即退出码 1，拒绝使用漂移或篡改的快照；JSON 证据中记录 `snapshot.docSha256Verified=true` 与 `snapshot.docContentVerified=true`。

## 追踪状态口径

每项验收在状态输入中必须包含字段：`id`、`status`、`statusDetail`、`runMode`、`authorization`、`evidence`、`evidenceChecklist`、`firstPass`、`rework`、`gaps`、`nextStep`。未知字段同样拒绝（防止拼写错误绕开校验）。

| 字段 | 取值与含义 |
| --- | --- |
| `status` | `passed`（真实通过）或 `not_passed`（未通过）。未运行、缺授权、仅有离线/合成证据时必须为 `not_passed` |
| `runMode` | `not_run`、`offline`、`synthetic`、`real`（最高执行证据级别；仅 `real` 允许 `passed`） |
| `authorization` | `not_required`、`granted`、`pending`（`pending` 表示真实运行依赖用户授权/预算/外网/真机资源） |
| `evidence` | 证据引用数组（文件/提交/复核报告/工单）；`passed` 时不得为空 |
| `evidenceChecklist` | 5 项证据清单布尔值：`requirement`、`execution`、`targetVerification`、`independentReview`、`evidenceReference` |
| `firstPass` | 是否首次即通过；仅当 `status=passed` 且 `rework=0` 时可为 `true` |
| `rework` | 非负整数，记录既有离线/合成复核的返工轮次（FAIL/Minor 整改后的增量复核） |
| `gaps` | 当前缺口列表；`not_passed` 时必须非空 |

### fail-closed 规则（任何一条触发即非 0 退出且不写 `--out`）

1. **快照/状态缺字段或类型错误**：缺任一字段、非布尔清单项、`rework` 非非负整数、未知字段。
2. **伪通过**：
   - 未运行项（`runMode=not_run`）标 `passed`；
   - 离线/合成证据（`runMode=offline|synthetic`）标 `passed`（离线合成不得计为真实通过）；
   - 缺授权项（`authorization=pending`）标 `passed`；
   - 无证据（`evidence=[]`）标 `passed`；
   - 证据清单任一字段不为 `true` 标 `passed`。
3. **首试与返工矛盾**：`firstPass=true` 但 `status!=passed`，或 `firstPass=true` 且 `rework>0`（一次失败后的成功不得补记为首试通过）。
4. **重复计数**：状态中重复验收项 ID、数量不等于 26、缺项/多项、未知 ID；快照中重复 KR ID、重复验收项 ID、单条 KR `items` 内重复引用或主责归属不唯一。同一验收项在多个 KR 间被引用（主责 + 贯穿）合法，但全局统计只计一次，`krTable` 行内引用去重且与矩阵计数一致。
5. **快照漂移与绑定**：主线文档 sha256、完整 40 位 `source.commit`、`source.branch`、`source.bytes` 或 `snapshotId` 与固定值不一致；主线文档正文解析结果（KR 表、量化表、26 项验收表）与快照任一字段不一致；状态 `basis.mainlineSnapshotId` 缺失或与快照 `snapshotId` 不等。

## 当前统计（2026-12-21 离线/合成追踪）

- **16 KR × 26 项状态**：全部 26 项 `not_passed`；真实通过 `0/26 = 0%`；首次通过 `0/26 = 0%`。
- **返工**：`23` 项各有 1 轮返工记录，共 `23` 轮（每项最多 1 轮）：KR1.5（SDK-01..05，5）、KR1.7（LIVE-01..05，5）、KR1.8（REMOTE-01..04，4）、KR1.6（WEB-02/04/05/06，4）、KR1.3（DESK-01/04/05，3）、KR1.2（WEB-07，1）、KR1.4（WEB-03，1）。返工依据是各本地分支的复核后整改提交：`211004b`、`04e09db`、`40d9ca0`、`def62c0`、`da2fd27`、`7101bbf`、`cac3039`、`4e214f4`、`63bd015`；每项按一次复核意见整改计 1 轮，不重复累计。
- **证据完整率**：`98/130 = 75.38%`（5 项清单 × 26 项）；5 项全齐（5/5）的验收项 `0/26 = 0%`。缺项分布：`targetVerification` 0/26（真实目标端验证均未发生）、`execution` 23/26（WEB-01、DESK-02、DESK-03 未运行）、`independentReview` 23/26（WEB-01、DESK-02、DESK-03 未运行故未复核；WEB-02/WEB-06 依据复核 spec 与 7101bbf 整改提交判定）。
- **运行模式**：`not_run=3`（WEB-01、DESK-02、DESK-03）、`offline=20`、`synthetic=3`（DESK-01、DESK-04、DESK-05）、`real=0`。
- **待授权（pending）**：15 项——SDK-01、SDK-05、WEB-01、DESK-01、DESK-02、DESK-03、LIVE-01..05、REMOTE-01..04。

### 16 KR 汇总表

| KR | 角色 | 引用项 | 通过/项 | 首次通过 | 返工轮次 | 证据字段 |
| --- | --- | --- | --- | --- | --- | --- |
| KR1.1 真实浏览器任务完成与安全 | 主责 | WEB-01 | 0/1 | 0 | 0 | 2/5 |
| KR1.2 稳定操作可回放，重入不重放 | 主责 | WEB-07 | 0/1 | 0 | 1 | 4/5 |
| KR1.3 Windows 后台不干扰与 Mac 原生桌面 | 主责 | DESK-01、DESK-02、DESK-03、DESK-04、DESK-05 | 0/5 | 0 | 3 | 16/25 |
| KR1.4 统一插件面板和标注复验 | 主责 | WEB-03 | 0/1 | 0 | 1 | 4/5 |
| KR1.5 面向第三方的稳定 SDK | 主责 | SDK-01、SDK-02、SDK-03、SDK-04、SDK-05 | 0/5 | 0 | 5 | 20/25 |
| KR1.6 多 Profile 和多泳道前端回归 | 主责 | WEB-02、WEB-04、WEB-05、WEB-06 | 0/4 | 0 | 4 | 16/20 |
| KR1.7 语音与文字连续控制 | 主责 | LIVE-01、LIVE-02、LIVE-03、LIVE-04、LIVE-05 | 0/5 | 0 | 5 | 20/25 |
| KR1.8 AD 通过 SDK 操作远端串流画面 | 主责 | REMOTE-01、REMOTE-02、REMOTE-03、REMOTE-04 | 0/4 | 0 | 4 | 16/20 |
| KR2.1 观察和回放延迟 | 贯穿 | WEB-07、DESK-04、SDK-02 | 0/3 | 0 | 3 | 12/15 |
| KR2.2 首试成功与恢复速度 | 贯穿 | SDK-04、DESK-05、LIVE-03、REMOTE-03 | 0/4 | 0 | 4 | 16/20 |
| KR2.3 空闲和运行时资源 | 贯穿 | SDK-01、DESK-01、DESK-02 | 0/3 | 0 | 2 | 10/15 |
| KR2.4 插件和交互响应 | 贯穿 | WEB-04、WEB-05、LIVE-02、LIVE-03 | 0/4 | 0 | 4 | 16/20 |
| KR3.1 Agent 端到端交付 | 贯穿 | SDK-01、WEB-01、DESK-03、REMOTE-04 | 0/4 | 0 | 2 | 12/20 |
| KR3.2 副作用账本、权限与轨迹 | 贯穿 | SDK-03、SDK-04、LIVE-05、REMOTE-02、REMOTE-03 | 0/5 | 0 | 5 | 20/25 |
| KR3.3 统一设计系统与视觉回归 | 贯穿 | WEB-02、WEB-03、DESK-04、LIVE-02 | 0/4 | 0 | 4 | 16/20 |
| KR3.4 构建效率与验证可靠性 | 贯穿 | SDK-05、WEB-07、DESK-03 | 0/3 | 0 | 2 | 10/15 |

> 说明：KR 行内统计只覆盖该 KR 引用的唯一验收项（单条 KR 内重复引用直接 fail-closed，行内计算同时按唯一 ID 去重）；同一验收项可同时出现在 1 条主责 KR 与多条贯穿 KR 中，但全局统计对 26 项各计一次（主责矩阵单元格总数 = 26），不按 KR 重复累加。

## 命令与退出码

```text
# 运行基线与落盘仓库外 JSON 证据（rc=0）
node scripts/okr-acceptance-trace-baseline.mjs --out <okr-evidence>/acceptance-trace-20261221.json

# 定向回归（正向 + 负向，rc=0）
node --test tests/okr-acceptance-trace-baseline.test.mjs

# 静态门禁（rc=0）
pnpm run check
pnpm run check:docs
pnpm run check:harness
```

CLI 选项：`--out <path>`（写完整 JSON 证据）、`--state <path>`、`--snapshot <path>`、`--doc <path>`（校验 sha256 与正文逐字段一致性）、`--json`、`--help`。输出确定性（无墙钟时间戳），重复运行字节一致。退出码：`0` 成功；`1` fail-closed 校验失败或运行错误（不写 `--out`，stdout 不输出 `ok: true`）；`2` 参数错误。

## 如实披露与局限

- **当前为离线/合成状态追踪，不代表真实首试或真机通过**：26 项均未取得真实首试、真实目标端或真机通过证据，`status` 一律 `not_passed`、`firstPass` 一律 `false`；离线/合成结果不计入真实通过（脚本对伪造 `passed` 直接 fail-closed）。
- **真实运行依赖用户授权**：浏览器 66 题真实首试（item 120）、Windows 桌面 65 题真实桌面（item 121）、Mac 真机（DESK-02/03）、真实 AD 联调与真机串流（REMOTE）、真实麦克风/STT/叠加层（LIVE）、真实发布通道升级/回滚（SDK-05）均保持 pending，等待用户授权或真机资源。
- **证据完整率口径**：5 项清单中的 `targetVerification`（真实目标端验证）当前 0/26；`execution` 仅代表离线/合成执行已发生；`independentReview` 仅在可核对独立复核证据时为 `true`（WEB-02/WEB-06 在证据目录未归档独立复核报告，按复核 spec 与整改提交 7101bbf 判定；WEB-01、DESK-02、DESK-03 未运行，保守记 `false`）。
- **返工口径**：`rework` 只统计既有离线/合成复核轮次（复核意见/Minor 整改后的提交，分别为 `211004b`、`04e09db`、`40d9ca0`、`def62c0`、`da2fd27`、`7101bbf`、`cac3039`、`4e214f4`、`63bd015`），不代表真实验收返工，也不补记首次通过。
- **状态来源**：状态输入整理自 2026-12-21 仓库外只读盘点 `kr-gap-plan-20261221.md` 第 2、4 节与既有本地/合并证据；后续证据变化（如 item 120/121 授权后真机运行）需更新状态 JSON、保持 fail-closed 校验后重跑本工具，不得手工改统计数字。
- **残余风险**：WEB-02/WEB-06 的独立复核报告未归档在证据目录，当前依据复核 spec 与整改提交判定为已复核，后续应归档报告以加强溯源；KR1.3 的 DESK-04/05 授权字段按盘点状态记 `not_required`，但真实 UIA/叠加层验证仍在缺口与真实运行依赖中；主线文档若在后续提交中更新，需同步刷新快照与 sha256。
