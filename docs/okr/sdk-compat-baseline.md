# SDK 中断/重试与版本兼容离线基线（SDK-04 / SDK-05）

本基线记录 AAP KR1.5 公共 SDK 第二增量切片（SDK-04 中断与重试、SDK-05 版本兼容）的离线合成验证（HOST-SAFE-01，不触碰真实浏览器/桌面/账号/外网）。权威契约与用法见 [公共 SDK](../sdk.md)；仓库外脱敏运行记录按约定保存在本机 Bot Home 的 `okr-evidence/sdk-0105-01-slice2/`（含 `red-run.txt`、`green-run-1.txt`、`red-run-2.txt`、`green-run-2.txt`、`legacy-sample.json`、`ad-sample.json`）。

## 1. 范围与落点

| 切片 | 落点 |
| --- | --- |
| SDK-04 回执丢失注入 | [sdk/synthetic-driver.mjs](../../sdk/synthetic-driver.mjs)：`loseNextReceipt({ mode: 'unknown' \| 'throw' })` 在写入生效后丢弃回执并发出 `receipt_lost` 事件 |
| SDK-04 对账语义修复 | [sdk/index.mjs](../../sdk/index.mjs)：`RECONCILIATION_REQUIRED` 重试返回 `unconfirmed: true` 并保留原未知状态/账本；拒绝文案说明先 `readResult` 对账再用新 `operationId` |
| SDK-04 回归用例 | [tests/sdk.test.mjs](../../tests/sdk.test.mjs)：新增 6 个 SDK-04 用例 |
| SDK-05 契约版本与检测 | [sdk/compat/compat.mjs](../../sdk/compat/compat.mjs)：`SDK_CONTRACT_VERSION = 1.1.0`、`checkCallerCompatibility`、`checkContractSurface`；[sdk/index.mjs](../../sdk/index.mjs) 导出并暴露 `contractVersion` |
| SDK-05 冻结夹具与样例 | [sdk/compat/contract-v1.json](../../sdk/compat/contract-v1.json)（冻结自 `424d212` 的 v1.0.0 表面）、[sdk/compat/legacy-caller-v1.mjs](../../sdk/compat/legacy-caller-v1.mjs)、[sdk/compat/ad-adapter-sample-v1.mjs](../../sdk/compat/ad-adapter-sample-v1.mjs)、[sdk/compat/contract-v2-breaking.json](../../sdk/compat/contract-v2-breaking.json) |
| SDK-05 回归用例 | [tests/sdk.test.mjs](../../tests/sdk.test.mjs)：新增 2 个 SDK-05 用例 |
| 契约文档 | [docs/sdk.md](../sdk.md)：中断/重试矩阵、版本与兼容策略、不支持矩阵、迁移示例 |

## 2. 红→绿证据

测试先写、后实现，真实运行记录：

| 阶段 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 红（实现前） | `node --test tests/sdk.test.mjs` | 1 | 13 个测试：9 pass / 4 fail。失败项：`driver.loseNextReceipt is not a function`（2 个回执丢失/异常用例）、`ERR_MODULE_NOT_FOUND` 找不到 `sdk/compat/compat.mjs`（2 个兼容用例） |
| 绿（实现后） | `node --test tests/sdk.test.mjs` | 0 | 13 pass / 0 fail / 0 skipped（耗时约 1.5s） |
| 样例 | `node sdk/compat/legacy-caller-v1.mjs` | 0 | `ok: true`、`writeCount: 1`、`replay: OPERATION_ALREADY_APPLIED`、`scopeDenied: SCOPE_DENIED`、`afterStop: BINDING_STOPPED` |
| 样例 | `node sdk/compat/ad-adapter-sample-v1.mjs` | 0 | `ok: true`、`writeCount: 1`、`route: desktop`、`frame: frame-000`、`afterStop: BINDING_STOPPED` |

既有 5 个 SDK 用例未删除、未弱化，绿跑全部通过。

说明：原始红跑中的 4 个失败项才是红→绿证据（2 个回执丢失/异常用例 + 2 个兼容用例）；其余 4 个新增 SDK-04 用例（已应用回执丢失重放、`cancel({ operationId })`、`close()` 在途、目标丢失后重试）在 `424d212` 基线即绿，属于既有行为回归覆盖，不计入红→绿证据。`sdk/index.mjs` 的 `RECONCILIATION_REQUIRED` 对账语义修复由 `tests/sdk.test.mjs` 的 `unconfirmed` 断言钉住（复核探针：旧 `sdk/index.mjs` + 新驱动时相应断言失败）。复核整改轮新增 fail-closed 校验用例后，`node --test tests/sdk.test.mjs` 红跑为 11 pass / 2 fail（`checkContractSurface` 对畸形契约返回 `ok: true`、未声明的部分契约未报缺失组），实现后绿跑 13 pass / 0 fail。

## 3. SDK-04 场景与实测结果

| 场景 | 关键断言 | 实测 |
| --- | --- | --- |
| 写前挂起（暂停）后取消 | `holdNextAction` 挂起期间目标零写；`cancel({ operationId })` 返回 `cancelledOperations: ['cancel-write-1']`、`inFlight: 0`、`dispatchedAfterCancel: 0`、`writesAfterCancel: 0`；在途结果 `TASK_CANCELLED` / `not_dispatched` / `state: 'cancelled'` / `unconfirmed: false`；驱动 `write_applied` 次数 0，`writeCount: 0` | 通过 |
| 写前挂起后 `close()` | `close()` 中止并等待结算；在途结果同上；绑定转 `stopped`；`listOperations` 记录 `cancelled`/`not_dispatched`；无 `operation_completed` applied 事件 | 通过 |
| 已应用但回执丢失后重试 | 首次写 `writeCount: 1`；同 `operationId` 重放 `OPERATION_ALREADY_APPLIED` / `effect: 'not_dispatched'` / `state: 'applied'`，零新写；共享同一 `dataDir` 的第二 SDK 入口账本读回 `applied`/`completed: true`/`unconfirmed: false`；新 `operationId` 成功，`writeCount: 2`，每个 `operationId` 的 `write_applied` 恰好 1 次 | 通过 |
| 未知写入（`mode: 'unknown'`）与对账 | 写已生效 `writeCount: 1`；结果 `EFFECT_UNKNOWN` / `state: 'unknown'` / `effect: 'unknown'` / `unconfirmed: true`；同 `operationId` 重试 `RECONCILIATION_REQUIRED` / `effect: 'not_dispatched'` / `unconfirmed: true`，零新写；跨 SDK 入口账本读回仍 `unknown`；只读核对目标值后新 `operationId` 写成功 `writeCount: 2`；原未知操作保持 `unknown`，再重放仍拒绝，原操作 `write_applied` 恒为 1 次 | 通过 |
| 驱动写后抛错（`mode: 'throw'`，desktop 域） | 写入已生效 `writeCount: 1`；记录 `EFFECT_UNKNOWN` / `unknown` / `unconfirmed: true`；同 `operationId` 重试 `RECONCILIATION_REQUIRED`、零新写；新 `operationId` 成功 `writeCount: 2` | 通过 |
| 目标丢失后的重试确定性 | 原目标关闭后首次 `TARGET_UNAVAILABLE` / `requiresRebind: true` / `not_dispatched`；原绑定重试 `REBIND_REQUIRED`；绑定到替换目标后同 `operationId` 返回 `OPERATION_BINDING_MISMATCH` 且 `ledger.target` 仍为原目标；替换目标 `writeCount: 0`；新 `operationId` 写入成功 `writeCount: 1` | 通过 |

## 4. SDK-05 兼容场景与实测结果

- 当前契约版本：`SDK_CONTRACT_VERSION = '1.1.0'`，`sdk.contractVersion` 与 `capabilities().contractVersion` 一致；包版本 `SDK_VERSION = '0.1.123'` 与 SemVer 模式匹配。
- 冻结 v1.0.0 契约（`contract-v1.json`）表面检查：`checkContractSurface` 零缺口（包导出、入口导出、SDK 方法、能力/绑定/执行结果/读回/操作字段、域、动作、合成驱动方法、错误码、事件类型全部命中）。契约校验为 fail-closed：缺少 `schemaVersion`/`contractVersion`/必需 `surface` 组或 `package` 声明即 `ok: false`，仅显式 `declaredIncompatible: true` 的负向夹具允许部分列出。错误码/事件表面由运行时校准（拒绝、unknown 对账、取消、目标丢失/重绑路径实际触发）与源码表面（`sdk/index.mjs` + `cross-process-lease.mjs` + `state-kernel.mjs`）共同核对。
- 兼容升级：样例仅使用冻结 v1.0.0 表面的字段/方法（`legacy-caller-v1.mjs` 与 `ad-adapter-sample-v1.mjs`），在当前 1.1.0 SDK 上通过（写计数均为 1，停止后均 `BINDING_STOPPED`）。
- 版本判定：`1.0.0 → 1.1.0` 与 `1.0.0 → 1.4.0` 为 `compatible: true`；`1.0.0 → 2.0.0` 为 `major_mismatch`；`2.0.0 → 1.1.0` 为 `major_mismatch`；`1.2.0 → 1.1.0` 为 `caller_requires_newer_minor`；非法版本串为 `invalid_contract_version`（`ok: false`）。
- 不兼容检测：`contract-v2-breaking.json`（声明 `2.0.0`、`declaredIncompatible: true`、仅列破坏增量）在升级前被版本检查拒绝，并被表面检查列出缺失项 `entryExports.createAapSdkV2`、`sdkMethods.executeAction`、`capabilityFields.budget`、`errorCodes.OP_DUPLICATE`，且不会把未列出的组误报为缺组；同一夹具去掉 `declaredIncompatible` 后会额外报缺失 surface 组（如 `contract.surface.bindingFields`、`contract.surface.eventTypes`）；v1 夹具作为对照仍 `ok: true`。
- 文档同步：`docs/sdk.md` 覆盖全部 25 个公共错误码与 9 个公共事件类型，并声明不支持矩阵与迁移示例。

## 5. 门禁命令与退出码

| 命令 | 退出码 | 结果摘要 |
| --- | --- | --- |
| `node --test tests/sdk.test.mjs` | 0 | 13 pass / 0 fail |
| `node scripts/run-node-test.mjs tests/sdk.test.mjs` | 0 | 13 pass / 0 fail |
| `node sdk/compat/legacy-caller-v1.mjs` | 0 | `ok: true` |
| `node sdk/compat/ad-adapter-sample-v1.mjs` | 0 | `ok: true` |
| `node scripts/check-node.mjs` | 0 | 版本检查通过 |
| `node scripts/check-docs.mjs` | 0 | 文档链接与路径检查通过 |
| `node scripts/check-harness.mjs` | 0 | 测试归类、红线与反过拟合检查通过 |
| `pnpm run build` | 0 | `tsc --build tsconfig.build.json` 通过 |
| `pnpm run check` | 0 | `tsc -p tsconfig.json` 通过 |
| `pnpm run check:docs` | 0 | 文档检查通过 |
| `pnpm run check:harness` | 0 | Harness 检查通过 |

## 6. 残余风险与未验证缺口

- 真实发布通道升级未实测：没有已发布旧版 SDK 安装包/npm/GitHub Release 通道；本切片第 7 节新增本地 `npm pack` tarball 离线模拟安装→升级→回滚样例，但仍无真实发布通道；真实发布通道升级、回滚与热切仍标为待验证/待授权。
- v2 仅为“声明不兼容”的检测夹具，未实现 v2 API；迁移示例是假设性步骤说明。
- 真实浏览器/桌面驱动适配仍未实现，全部动作仅运行在内存合成 fixture 上（HOST-SAFE-01）。
- 跨设备/多机账本共享与跨进程租约冲突路径未纳入本切片。
- `scripts/aap-bundle.mjs` 尚未纳入 `sdk/` 打包，热更新白名单未覆盖 SDK。

## 7. L12 独立项目离线安装、兼容升级与回滚样例（SDK-01 / SDK-05）

落点：
- 样例调用方：[examples/sdk-install/app.mjs](../../examples/sdk-install/app.mjs)（独立项目通过包名 `agent-automation-platform/sdk` 完成能力/列表/绑定/读/写/点击/账本读回/事件/停止/停止后拒绝/关闭）与 [examples/sdk-install/contract-check.mjs](../../examples/sdk-install/contract-check.mjs)（读取已安装包内冻结契约夹具并校准运行时表面，检查 v1 兼容、v1 表面与 v2 破坏性契约提前阻断）。
- 执行器：[scripts/okr-sdk-install-sample.mjs](../../scripts/okr-sdk-install-sample.mjs)（生成仓库外证据 JSON；`--out` 必须位于仓库外，否则 CLI 退出码 2）。
- 回归：[tests/okr-sdk-install-sample.test.mjs](../../tests/okr-sdk-install-sample.test.mjs)（已登记到 `package.json` 的 `test` 脚本）。
- 打包闭包：[package.json](../../package.json) 新增 `files` 最小清单（`sdk/` + `mcp/hub.mjs` + `mcp/shared/` 运行闭包），由 `tar -tzf` 逐项校验，缺任一文件即 fail-closed。

流程：本地 `npm pack --offline --ignore-scripts` 打当前 `v1.1.0` tarball；离线模拟 `v1.0.0` 基线包（仅固定 `SDK_CONTRACT_VERSION='1.0.0'`、包版本加 `-sim-v1`）；在空临时项目 `npm install --offline --no-save`（临时 `npm_config_cache`，不触碰真实全局 npm 缓存）安装基线包并运行调用方与冻结 `legacy-caller-v1.mjs`；离线升级到当前 tarball，验证调用方 SHA-256 未变且旧/新样例原样通过；用 `contract-v2-breaking.json` 确认 `major_mismatch` 与四项表面缺口（`entryExports.createAapSdkV2`、`sdkMethods.executeAction`、`capabilityFields.budget`、`errorCodes.OP_DUPLICATE`）；离线回滚到基线包并重跑旧样例；最后清理临时项目、cache、pack 产物与基线暂存。

红→绿证据（2026-12-21）：
| 阶段 | 命令 | 退出码 | 结果 |
| --- | --- | --- | --- |
| 红（实现前） | `node --test tests/okr-sdk-install-sample.test.mjs` | 1 | 0 pass / 1 fail（`scripts/okr-sdk-install-sample.mjs` 尚不存在，模块加载 `ERR_MODULE_NOT_FOUND`） |
| 绿（实现后） | `node --test tests/okr-sdk-install-sample.test.mjs` | 0 | 8 pass / 0 fail（含 2 个纯函数 fail-closed、正向全流程、缺文件/升级破坏旧调用方/v2 未提前检测/回滚安装失败 4 个集成负向、CLI 参数退出码 2 用例） |
| 样例证据 | `node scripts/okr-sdk-install-sample.mjs --out <Bot Home>/okr-evidence/sdk-install-sample-20261221.json` | 0 | 18/18 步骤通过、7 项结论全真；当前 tarball `sha256=31569fe4bdaf6593a392dad450aa74ece8ca1997c472f2335cff14bd0d4ed579`（142331 字节），基线模拟包 `sha256=3dfdef44b9b13eaa954657001913bcf145a722bdf1000820eccad7cf2ff9fd11` |
| 既有回归 | `node --test tests/sdk.test.mjs` | 0 | 13 pass / 0 fail（见本次收尾实测） |

诚实披露：
- 这是离线模拟：不访问 registry、不联网、不发布任何包、不触碰真实全局 npm 缓存；v1.0.0 基线包由当前源码复制并仅改契约版本常量与 `-sim-v1` 包版本，并非真实已发布旧版包。
- 真实发布通道（npm/GitHub Release）升级、回滚与热切实测仍待验证、待授权；本样例不代表真实发布通道通过。
- v2.0.0 仅做安装前检测，未实现、未安装 v2 API；仅验证合成 fixture 驱动；跨平台/跨 npm 版本与真实浏览器/桌面驱动未验证。
