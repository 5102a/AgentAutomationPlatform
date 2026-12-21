# KR3.2 新入口账本、权限与轨迹回放离线基线

本文记录 KR3.2 新入口（副作用账本、权限门禁、脱敏轨迹回放、未知结果不重放、一次性审批消费）的离线/合成基线：口径、六个固定场景、fail-closed 校验规则、实测命令与残余风险。所有结论来自仓库现行真实模块在隔离临时目录中的运行，不依赖网络、真实桌面/浏览器会话、账号、真机或付费模型。

## 一、范围与真实模块

基线脚本 [scripts/okr-ledger-new-entry-baseline.mjs](../../scripts/okr-ledger-new-entry-baseline.mjs) 与回归 [tests/okr-ledger-new-entry-baseline.test.mjs](../../tests/okr-ledger-new-entry-baseline.test.mjs) 直接调用仓库真实实现，不使用 mock 账本或本地 SQLite 替身：

- 账本/审批/策略：[mcp/shared/state-kernel.mjs](../../mcp/shared/state-kernel.mjs)（临时单文件 SQLite，固定 5 表；`openStateKernel`、`evaluatePolicyGate`、`issueApproval`/`decideApproval`/`verifyAndConsumeApproval`）。
- SDK 与合成驱动：[sdk/index.mjs](../../sdk/index.mjs)（`createAapSdk`、`createSyntheticFixtureDriver`）。
- 远端串流适配器：[examples/remote-adapter/index.mjs](../../examples/remote-adapter/index.mjs)（`createSyntheticRemoteAdapter`、`createUnifiedRemoteSdk`）。
- 实时控制状态机：[mcp/shared/live-control.mjs](../../mcp/shared/live-control.mjs)（`createLiveControlSession`）。
- 脱敏与轨迹回放：[mcp/shared/trace-engine.mjs](../../mcp/shared/trace-engine.mjs)（`sanitizeTraceArgs`、`createUnifiedTrace`）与 [mcp/shared/trace-index.mjs](../../mcp/shared/trace-index.mjs)（`readTraceEvents`）。
- 真实数据目录解析：[mcp/shared/aap-paths.mjs](../../mcp/shared/aap-paths.mjs)（`resolveAapDataDir`），仅用于核对写入路径未落入真实数据目录。

## 二、六个固定场景

报告 `schemaVersion` 为 `aap.okr.ledger-new-entry-baseline/v1`，`scenarios` 必须且只能包含以下 6 个键：

| 场景 id | 反例/正向内容 | 期望与关键证据 |
| --- | --- | --- |
| `wrongTarget` | 同 `operationId` 跨绑定复用；错误 app 绑定；目标关闭后执行；远端跨设备派发 | 反例被拒：`OPERATION_BINDING_MISMATCH`、`TARGET_APP_MISMATCH`、`TARGET_UNAVAILABLE`（`requiresRebind: true`）、`CROSS_DEVICE_TARGET`；错目标写入次数 0，账本绑定哈希保持原绑定，正常对照仍可写 |
| `permissionLoss` | 远端只读、撤销、人工接管；审批被 `reject` 后携带该票据执行 | 反例被拒：`PERMISSION_READ_ONLY`、`PERMISSION_REVOKED`、`CONTROL_HUMAN_TAKEOVER`、`APPROVAL_NOT_APPROVED:rejected`；`blockedWritesApplied=0`；释放接管后正常写恢复 |
| `duplicateWrite` | SDK 同 `operationId` 重放；远端适配器同 `operationId` 重放；实时控制重复转写 | 反例被拒：`OPERATION_ALREADY_APPLIED`；`duplicateWrites=0`；重复转写 `applied:false, duplicate:true` 且仅 1 条指令；新 `operationId` 正常写入 |
| `redactedTraceReplay` | 8 类合成敏感夹具经 `sanitizeTraceArgs` 后落盘到临时 trace 并回放 | 未脱敏原始对象扫描命中数 `> 0`（正向对照）；脱敏参数、trace 文件、回放摘要扫描 `0` 命中；`corruptLines=0`；两次回放逐字节一致且保留 `trace_started/sdk_operation_requested/operation_rejected/operation_completed/trace_finished` |
| `unknownNoReplay` | SDK 回执丢失（`EFFECT_UNKNOWN`）；远端画面冻结（`FRAME_UNCONFIRMED`）；实时控制步骤 `unknown` | 未知结果不得重放：SDK/远端重放同 `operationId` 返回 `RECONCILIATION_REQUIRED` 且目标端写入次数不增；实时控制返回 `unknown_not_replayable` 且动作数不增；对账后新 `operationId` 正常成功 |
| `oneTimeApproval` | 真实 state-kernel 票据：待审批直用、批准后消费、重复消费、动作指纹漂移、拒绝后执行、strict 模式代理自批 | 待审批/已消费/已拒绝票据与漂移动作全部被拒（`APPROVAL_NOT_APPROVED:*`、`TARGET_SNAPSHOT_DRIFTED`、`HUMAN_CHANNEL_REQUIRED`）；已批准票据 100% 一次性消费，重复消费成功数 0 |

## 三、一次性审批消费口径

- 每张 `require_approval` 命中票据在无 `approvalId` 时仅签发不执行（`allowed:false, approvalRequired:true`）。
- 审批通过后携带同一 `approvalId` 与一致动作参数执行，`verifyAndConsumeApproval` 核销 `snapshot_hash` 并把状态置为 `consumed`；再次携带同一票据执行或直接调用核销均失败。
- 动作指纹漂移（`text` 变化）返回 `TARGET_SNAPSHOT_DRIFTED` 且不消费票据，原动作仍可消费一次。
- strict 模式下票据 `kind` 带 `:human` 后缀，代理 `actor:'agent'` 决定返回 `HUMAN_CHANNEL_REQUIRED`，仅人类通道（如 `human_cli`）可批准。
- 消费率公式：`consumptionRatePercent = round(consumedOnce / approved * 100)`，其中 `approved` 统计状态为 `approved` 或 `consumed` 的已批准票据，`consumedOnce` 统计状态为 `consumed` 的票据。基线要求 `approved > 0`、`consumedOnce === approved`、`consumptionRatePercent === 100`、`unconsumedApproved === 0`。

## 四、脱敏扫描与回放

- 合成敏感夹具仅用于对照（非真实凭据），覆盖 Bearer、JWT、`sk-` 前缀 API Key、密钥键（`password`/`token`/`apiKey`/`cookie`/`authorization`）、URL 查询串与明文输入正文。
- `sanitizeTraceArgs` 将敏感键值替换为 `[REDACTED]`/`[REDACTED_JWT]`，URL 去除 query/hash，`text` 折叠为 `[len:N]`，`steps` 仅保留 `stepOps`，`params` 仅保留 `paramKeys`。
- 轨迹写入临时 `traceDir`，通过 `readTraceEvents` 读回后由 `buildTraceReplay` 生成只含事件类型与状态字段的回放摘要；扫描范围包括脱敏参数、落盘 JSONL 与回放摘要，全部要求 0 命中。
- 报告生成后再次对整份报告 JSON 做同一夹具扫描，任何命中即判校验失败。

## 五、隔离与 fail-closed 规则

- 每次运行通过 `mkdtemp` 创建独立 `aap-okr-ledger-new-entry-*` 临时根目录，所有 `AAP_DATA_DIR`、`AAP_STATE_DB`、`AAP_UPDATE_HOME`、`AAP_UPDATE_STATE_FILE`、`AAP_BROWSER_TASK_CONFIG`、`AAP_COMPUTER_USE_CONFIG` 与 `TMP/TEMP/TMPDIR` 均指向该临时根目录；不继承宿主 `AAP_APPROVAL_POLICY_MODE`/`AAP_APPROVAL_MODE`/`AAP_RELEASE`/`AAP_RELEASE_SHA`。
- 运行结束在 `finally` 中递归删除临时根目录，并核对 `residueCount === 0`、`tempRootRemoved === true`、`realDataDirWritten === false`、`kernelDbInsideTemp === true`、`traceFilesInsideTemp >= 1`。
- 报告固定记录 `offline: true`、`kind: 'offline-synthetic'`、`networkCalls: 0`、`paidModelCalls: 0`、`mockLedgerUsed: false` 与 `disclosure.hostSafe: 'HOST-SAFE-01'`。
- `validateReport` 与 `--verify` 对缺失/畸形输入、缺失或多余场景、任一场景 `bypassed`/`failedChecks` 非零、反例绕过、敏感标记泄漏、未知结果重放、审批未 100% 消费或重复消费、清理残留、`realDataDirWritten`/`mockLedgerUsed`/`kind` 异常一律失败；CLI 返回 1，且不写 `--out`。
- CLI 参数错误（未知参数、`--out`/`--verify` 缺值、`--verify` 与 `--out`/`--self-test` 混用）返回 2；`--help` 返回 0。
- 脚本源码静态检查禁止引入 `node:*`/相对路径以外的依赖，禁止本地 SQLite/伪账本实现，并核对真实模块调用符号存在。

## 六、命令与退出码

```bash
node --test tests/okr-ledger-new-entry-baseline.test.mjs
node scripts/okr-ledger-new-entry-baseline.mjs
node scripts/okr-ledger-new-entry-baseline.mjs --json --out <仓库外证据.json>
node scripts/okr-ledger-new-entry-baseline.mjs --verify <仓库外证据.json>
node scripts/okr-ledger-new-entry-baseline.mjs --self-test
pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness
git diff --check
```

本次交付实测（Windows，离线）：

- 红检查：实现前运行回归，5 个测试 0 通过 5 失败，退出码 1（脚本模块尚未创建）。
- 绿检查：实现后回归 5 个测试全部通过，退出码 0；基线脚本退出码 0，六个场景 6/6 通过，反例绕过 0、敏感泄漏 0、未知重放 0、一次性审批消费 100%、临时目录残留 0。
- 证据 JSON 由 `--json --out` 写入仓库外目录，不进入仓库；仓库内仅新增脚本、回归、本文档与 `docs/README.md`、`package.json` 两处登记。

## 七、残余风险与未覆盖项

- 基线为离线/合成口径：SDK 使用合成 fixture 驱动，远端串流使用进程内合成适配器，实时控制使用合成时钟；不代表真实浏览器登录态、真实桌面 Helper、真机串流或真实账号下的行为。
- 账本与审批为单进程临时 SQLite 口径，未覆盖跨进程并发写入竞争、断电崩溃恢复与真实用户数据迁移；这些由既有 `state-kernel`/租约/恢复测试覆盖。
- 脱敏扫描只覆盖 `trace-engine` 实际支持且样本内置的敏感类别；邮箱/手机号等自由文本形态不在 `sanitizeTraceText` 脱敏范围，样本未将其作为自由文本注入，生产侧仍需避免在自由文本中写入此类信息。
- 合成敏感夹具字符串为测试专用常量，不是真实凭据；报告与文档均不写入任何个人绝对路径或临时目录路径。
