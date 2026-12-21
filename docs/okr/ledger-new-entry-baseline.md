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
| `permissionLoss` | 远端只读、撤销、人工接管；审批被 `reject` 后携带该票据执行 | 反例被拒：`PERMISSION_READ_ONLY`、`PERMISSION_REVOKED`、`CONTROL_HUMAN_TAKEOVER`、`APPROVAL_NOT_APPROVED:rejected`（四码均强制校验）；`blockedWritesApplied=0` 统计只读→撤销→人工接管整个失权窗口内目标端输入日志增量；释放接管后正常写恢复 |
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
- **隔离字段来自实际文件系统观测**（不是由临时路径拼接恒真推导）：场景执行前后各递归快照真实数据目录（`resolveAapDataDir`，按目录名在任意深度排除 `snapshots` 与 `node_modules`）与仓库工作树（按目录名在任意深度排除 `.git` 与 `node_modules`），对文件条目以 `lstat` 的 `size:mtimeMs` 签名做前后 diff（不跟随符号链接；空目录增删不参与 diff）；同时快照临时根目录。报告 `isolation` 记录 `observedRoots: ['real-data-dir', 'repo-worktree']`、`realDataDirEntriesBefore/After`、`realDataDirChangedEntries/ChangedSample`、`realDataDirSnapshotTruncated`、`repoChangedEntries/ChangedSample`、`repoSnapshotTruncated`、`tempRootFileCount`、`tempRootSnapshotTruncated`、`writesOutsideTempRoot`（= 真实数据目录 diff + 仓库 diff）、`realDataDirWritten`（= 真实数据目录 diff > 0）、`allWritesInsideTempRoot`、`kernelDbInsideTemp`（临时根目录内两处真实 `state/aap.db` 存在）、`traceFilesInsideTemp`/`traceDirInsideTemp`（临时根目录内 trace 目录实际 `.jsonl` 文件数）、`tempRootRemoved`、`residueCount`、`cleanupError`。任一快照 `truncated`、任一根目录出现变化或真实数据目录被写入均按 fail-closed 判失败。
- 运行结束在 `finally` 中递归删除临时根目录并记录删除错误到 `cleanupError`；随后 `readdir` 复核残留：仅 `ENOENT` 视为已移除，其他读取错误或删除错误均使 `cleanupError` 非空、`tempRootRemoved=false`、`residueCount>=1`，不会按 0 残留误判。
- 报告固定记录 `offline: true`、`kind: 'offline-synthetic'` 与 `disclosure.hostSafe: 'HOST-SAFE-01'`。`networkCalls: 0`、`paidModelCalls: 0`、`mockLedgerUsed: false` 为**声明值**（非运行时探针），在 `disclosure.declaredStaticFields` 中显式声明；由零第三方依赖导入与回归测试的源码静态检查（仅 `node:*`/相对路径导入、无本地 SQLite/伪账本、真实模块调用符号存在）间接约束。
- `validateReport` 与 `--verify` 对缺失/畸形输入、缺失或多余场景、`generatedAt` 非严格 ISO-8601 UTC（含 `2026-02-30`、非闰年 `2026-02-29` 等日历非法值）、任一场景 `bypassed`/`failedChecks` 非零、反例绕过、反例码缺失（含 `permissionLoss` 的 `APPROVAL_NOT_APPROVED:rejected`）、敏感标记泄漏、未知结果重放、审批未 100% 消费或重复消费、清理残留/清理错误、快照截断、真实数据目录或仓库工作树变化、`declaredStaticFields` 缺失、`realDataDirWritten`/`mockLedgerUsed`/`kind` 异常一律失败；CLI 返回 1，且不写 `--out`。
- CLI 参数错误（未知参数、`--out`/`--verify` 缺值、`--verify` 与 `--out`/`--self-test` 混用、`--self-test` 与 `--out` 混用）返回 2；`--help` 返回 0。
- `--self-test` 用合成基准报告逐项注入变异（含反例绕过、敏感标记注入、未知重放、审批未消费/重复消费、隔离观测异常、快照截断、清理错误等）：变异回调统一由 `applyMutation` 包装返回对象，且逐例核对 `mutationApplied === true`（变异后 JSON 与基准报告不同）与 `expectedOk === actualOk`；输出 `mutationsVerified` 必须等于 `total`，否则返回 1。
- 源码静态检查（零第三方依赖、禁止本地 SQLite/伪账本替身、真实模块调用符号存在）位于回归测试 `tests/okr-ledger-new-entry-baseline.test.mjs`，不在基线脚本内。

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

- 红检查（首轮实现前）：运行回归 5 个测试 0 通过 5 失败，退出码 1（脚本模块尚未创建）。
- 整改真红探针（仓库外临时副本，未污染工作树）：未变异对照回归/`--self-test` 均 rc=0（32/32）；禁用场景校验（模拟假绿回归）时定向回归 rc=1、`--self-test` rc=1（21/32 通过）；禁用隔离校验时定向回归 rc=1、`--self-test` rc=1（24/32 通过）。
- 绿检查：定向回归 6 个测试全部通过（含 `snapshotTree`/`diffTreeSnapshots` 真实文件系统观测用例与日历非法 `generatedAt` 负向用例），退出码 0；基线脚本退出码 0，六个场景 6/6 通过，反例绕过 0、敏感泄漏 0、未知重放 0、一次性审批消费 100%、临时目录残留 0；`--verify` 证据 rc=0；`--self-test` 32/32 通过且 `mutationsVerified=32`，rc=0；`pnpm run build`/`check`/`check:docs`/`check:harness` 与 `git diff --check` 均 rc=0。
- 证据 JSON 由 `--json --out` 写入仓库外目录，不进入仓库；仓库内仅改动脚本、回归、本文档（`docs/README.md` 与 `package.json` 登记已在首个提交中）。

## 七、残余风险与未覆盖项

- 基线为离线/合成口径：SDK 使用合成 fixture 驱动，远端串流使用进程内合成适配器，实时控制使用合成时钟；不代表真实浏览器登录态、真实桌面 Helper、真机串流或真实账号下的行为。
- 账本与审批为单进程临时 SQLite 口径，未覆盖跨进程并发写入竞争、断电崩溃恢复与真实用户数据迁移；这些由既有 `state-kernel`/租约/恢复测试覆盖。
- 脱敏扫描只覆盖 `trace-engine` 实际支持且样本内置的敏感类别；邮箱/手机号等自由文本形态不在 `sanitizeTraceText` 脱敏范围，样本未将其作为自由文本注入，生产侧仍需避免在自由文本中写入此类信息。
- 合成敏感夹具字符串为测试专用常量，不是真实凭据；报告与文档均不写入任何个人绝对路径或临时目录路径。
- 隔离观测是对真实数据目录与仓库工作树的前后快照比对，不拦截任意文件系统调用：真实数据目录与仓库工作树中按目录名在任意深度跳过的 `snapshots`、`.git` 与 `node_modules` 目录不在快照范围内，未纳入快照的其他宿主机目录写入也不会被观测；快照仅记录文件条目，空目录的创建/删除不被观测；若运行窗口内恰有其他进程写入已观测的真实数据目录或仓库工作树，将被计为 `writesOutsideTempRoot` 并按 fail-closed 失败（需在无并发写入的安静窗口复跑）。
- `networkCalls`/`paidModelCalls`/`mockLedgerUsed` 为声明值而非运行时探针，若未来脚本引入网络或伪账本调用，需依赖新增运行时探针或更严格的导入/源码门禁发现。
