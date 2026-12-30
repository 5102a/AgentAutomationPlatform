# 公共 SDK

AAP 公共 SDK 为外部应用提供稳定、零第三方依赖的编程入口：查询能力、绑定浏览器 / 桌面 / 宿主目标、在范围内执行无害动作、读回账本与轨迹，以及停止绑定并拒绝停止后的新派发。入口为 [sdk/index.mjs](../sdk/index.mjs)，通过包导出 `agent-automation-platform/sdk`（或根入口 `agent-automation-platform`）加载；内置合成 fixture 驱动位于 [sdk/synthetic-driver.mjs](../sdk/synthetic-driver.mjs)，回归测试位于 [tests/sdk.test.mjs](../tests/sdk.test.mjs)。离线版本兼容契约与旧版调用方样例位于 [sdk/compat/compat.mjs](../sdk/compat/compat.mjs)、[sdk/compat/contract-v1.json](../sdk/compat/contract-v1.json)、[sdk/compat/legacy-caller-v1.mjs](../sdk/compat/legacy-caller-v1.mjs) 与 [sdk/compat/ad-adapter-sample-v1.mjs](../sdk/compat/ad-adapter-sample-v1.mjs)；独立项目离线安装、兼容升级与回滚样例位于 [examples/sdk-install/app.mjs](../examples/sdk-install/app.mjs)、[examples/sdk-install/contract-check.mjs](../examples/sdk-install/contract-check.mjs)、[scripts/okr-sdk-install-sample.mjs](../scripts/okr-sdk-install-sample.mjs) 与 [tests/okr-sdk-install-sample.test.mjs](../tests/okr-sdk-install-sample.test.mjs)，验收基线见 [SDK 兼容基线](okr/sdk-compat-baseline.md)。

## 快速开始

```js
import { createAapSdk, createSyntheticFixtureDriver } from 'agent-automation-platform/sdk';

const driver = createSyntheticFixtureDriver();
const target = driver.addTarget({
  domain: 'browser',
  app: 'demo-app',
  title: 'Demo',
  position: { x: 10, y: 20, width: 800, height: 600 },
  fields: { '#note': 'initial' },
});
const sdk = createAapSdk({ driver, dataDir: './sdk-data' });
try {
  const caps = await sdk.capabilities({ domain: 'browser', goal: 'read a note' });
  const bound = await sdk.bindTarget({
    domain: 'browser',
    app: 'demo-app',
    targetId: target.targetId,
    readScope: ['#note'],
    writeScope: ['#note'],
  });
  const read = await sdk.execute(bound.bindingId, {
    operationId: 'op-read-1',
    action: { type: 'read_text', selector: '#note' },
  });
  const write = await sdk.execute(bound.bindingId, {
    operationId: 'op-write-1',
    action: { type: 'set_text', selector: '#note', value: 'hello' },
  });
  const readback = await sdk.readResult({ operationId: 'op-write-1' });
  const stopped = await sdk.cancel({ bindingId: bound.bindingId });
  console.log({ caps: caps.ok, read: read.result, write: write.result, readback: readback.operation.state, stopped });
} finally {
  await sdk.close();
}
```

`dataDir` 会映射为 `AAP_DATA_DIR`，将 SQLite 账本、跨进程租约与统一轨迹隔离到指定目录，不触碰默认用户数据目录。未提供 `dataDir` 时沿用 `AAP_DATA_DIR` / 默认 AAP 数据目录。

## 公共 API

包入口导出 `SDK_VERSION`、`SDK_CONTRACT_VERSION`、`ENTRY_CAPABILITY_MATRIX`、`createAapSdk`、`createSyntheticFixtureDriver` 与 `checkCallerCompatibility`。`createAapSdk({ driver, dataDir, env, dbPath })` 返回对象含 `version`、`contractVersion`、`driver` 属性与以下方法：

| 方法 | 说明 |
| --- | --- |
| `capabilities({ domain, goal })` | 返回驱动与平台能力、支持的操作列表、限制说明、Hub 工具清单、`contractVersion` 与 `classifyTaskRoute` 路由建议。 |
| `listTargets({ domain, app })` | 列出驱动中的存活目标（不返回已关闭目标）。 |
| `bindTarget({ domain, app, targetId?, selector?, readScope?, writeScope?, device? })` | 显式绑定目标身份。`readScope` 默认 `['*']`，`writeScope` 默认 `[]`（默认只读）。返回 `bindingId`、`state: 'bound'`、`identityHash`、`target`、`device`、`scope`。 |
| `getBinding(bindingId)` | 读取绑定公开状态（`bound` / `rebind_required` / `stopped`）。 |
| `execute(bindingId, { operationId, action, waitTimeoutMs? })` | 执行单个动作：`read_text`、`set_text`、`click`。返回结果、状态、效果、`traceId`、`hubTraceId` 与账本记录。 |
| `readResult(operationId \| { operationId })` | 读回操作结果、完成/未确认标志、账本行与操作事件序列。未预留即被拒绝的操作返回 `OPERATION_NOT_FOUND`（拒绝记录见 `events` 的 `operation_refused`）。 |
| `cancel(bindingId \| { bindingId } \| { operationId })` | 中止在途操作、等待结算并冻结绑定；返回 `stopped`、`inFlight`、`dispatchedAfterCancel` 等确认字段。 |
| `events({ bindingId?, operationId?, type? })` | 读取 SDK 事件序列（单调递增 `seq`）。 |
| `listOperations({ bindingId? })` | 列出本进程记录的操作摘要。 |
| `close()` | 中止在途操作、等待结算，将 `bound` 绑定置为 `stopped`，并关闭 Hub 与 SQLite 账本。 |

支持的域：`browser`、`desktop`、`host`。`host` 目标用于表示宿主/设备侧合成目标，设备身份通过绑定结果中的 `device: { id, screen }` 固定；`identityHash` 包含域、目标 ID、实例令牌、应用与设备，不包含焦点、标题或位置。

### 返回与错误语义

- 读操作成功：`state: 'completed'`、`completed: true`、`effect: 'not_dispatched'`（无副作用）。
- 写操作成功：`state: 'applied'`、`effect: 'applied'`，结果含 `before` / `after`。
- 越出 `readScope` / `writeScope`：`error.code === 'SCOPE_DENIED'`，`effect: 'not_dispatched'`，不派发动作。
- 同一 `operationId` 已应用后重放：`error.code === 'OPERATION_ALREADY_APPLIED'`，`state: 'applied'`、`effect: 'not_dispatched'`、零新写，并记录 `operation_refused` 事件；已确认效果的操作不会再次派发。
- 同一 `operationId` 处于 `unknown`（或 `dispatching` / `cleanup_unverified`）时重放：`error.code === 'RECONCILIATION_REQUIRED'`、`effect: 'not_dispatched'`、`unconfirmed: true`，保留原 `state`（未知写入为 `unknown`）与账本，不派发也不改写；必须先 `readResult` 并通过独立读取核对目标终态，再用新的 `operationId` 发起新操作。未知状态会保留在账本中，不会因后续新操作自动变为已确认。
- 选择器匹配到多个同名同位置目标：`error.code === 'TARGET_AMBIGUOUS'`，返回候选列表，不按焦点自动挑选。
- 原目标消失（执行前或执行中）：首次派发返回 `error.code === 'TARGET_UNAVAILABLE'`、`requiresRebind: true`、`effect: 'not_dispatched'`，绑定转为 `rebind_required`；此后再次派发返回 `REBIND_REQUIRED`、`requiresRebind: true`，不预留操作也不派发。必须重新 `bindTarget`。
- 停止后新派发：`error.code === 'BINDING_STOPPED'`；在途动作被取消时返回 `error.code === 'TASK_CANCELLED'`、`effect: 'not_dispatched'`，读回为 `state: 'cancelled'`、`completed: false`、`unconfirmed: false`。`close()` 会把当前 `bound` 绑定置为 `stopped`（已是 `rebind_required` 或 `stopped` 的绑定保持不变），并等待在途操作结算。`settleFailure` 先判 `effect === 'unknown'` 再判 `code === 'TASK_CANCELLED'`：混合错误 `{ code: 'TASK_CANCELLED', effect: 'unknown' }` 或驱动在写后抛 `EFFECT_UNKNOWN` 时，结果仍保留 `state: 'unknown'`、`effect: 'unknown'`、`unconfirmed: true` 与磁盘 `unresolved` 写锁，绝不降级为 `TASK_CANCELLED` / `not_dispatched`；驱动返回 `{ ok: false, error: { code: 'EFFECT_UNKNOWN' } }` 且省略 `effect` 时同样按 `effect: 'unknown'` 处理。已消费重授权（`reauthorized`）的写在 `before_write` 被取消或非 `unknown` 失败时，锁恢复为 `needs_reauthorization` 并推进新的 `reauthorizationSeq`，绝不删锁放行旧绑定；写中若磁盘锁已被损坏（`invalid`）、被外部删除（`reason: 'lock_missing_during_write'`，不再误报为 `owned_by_other_operation`）或改属他方（`owned_by_other_operation:<opId>`），cancel/fail/success 路径均不静默删锁，保留证据并发出 `write_lock_cleanup_refused` 审计事件，操作与 SQLite 账本统一转为 `state: 'unknown'` / `effect: 'unknown'` / `unconfirmed: true` 并报 `RECONCILIATION_REQUIRED`（`corruptLock: true`）。
- 写意图锁拒绝：同一 `(identityHash, actionFingerprint)` 的写意图（`intentKey = sha256(JSON.stringify({ identityHash, actionFingerprint })).slice(0, 32)`，32 位小写十六进制）若已有 `unresolved` 锁，新的 `operationId` 或新绑定会被拒绝为 `RECONCILIATION_REQUIRED`（`effect: 'not_dispatched'`、`unconfirmed: true`）；若已有健康 `reconciled_applied` 锁，拒绝为 `OPERATION_ALREADY_APPLIED`（`state: 'applied'`、`unconfirmed: false`、`error.corruptLock: false`）；若锁已被其他绑定/操作消费为 `reauthorized`，拒绝为 `RECONCILIATION_REQUIRED`（`state: 'rejected'`、`unconfirmed: false`、`error.reason: 'reauthorized_by_other'`），绝不标 `OPERATION_ALREADY_APPLIED` / `applied`；读回确认未写入（`needs_reauthorization`）后，旧绑定仍执行拒绝为 `REAUTHORIZATION_REQUIRED`（`effect: 'not_dispatched'`、`error.requiresReauthorization: true`），必须新建绑定再授权。锁文件损坏、JSON 语法错误、`intentKey` 被篡改、`status` 非法、状态证据字段缺失/伪造（`needs_reauthorization` 缺 `resolution.decision === 'not_dispatched'` 或正整数 `reauthorizationSeq`；`reconciled_applied` 缺 `resolution.decision === 'applied'`；`reauthorized` 的 `reauthorizedBy.bindingId/operationId` 与顶层 `reauthorizedBindingId/reauthorizedOperationId` 不一致或 `reauthorizedFrom` 为空）、`domain` 非法、`action.type` 非枚举、`approvalScope.domain !== lock.domain` 或 `createdAt/updatedAt` 非正整数一律 fail-closed 返回 `RECONCILIATION_REQUIRED`（`unconfirmed: true`、`error.corruptLock: true`），绝不覆写也不放行写；`readResult` 的 `operation.invalidWriteLocks` 如实列出损坏/无效锁条目。拒绝结果统一带 `executorId`、`traceId`、`hubTraceId`、`intentKey` 与 `actionFingerprint`；已预留操作被锁拦截时（`lease`/`lease_arm` 阶段）响应顶层 `state` 与 `ledger` 一致为 `'rejected'`（`effect: 'not_dispatched'`），阻断方锁信息放在独立字段 `blockingLock`，绝不残留 `dispatching`；未预留就被拦截的早段拒绝保留观测到的阻断状态（如 `OPERATION_ALREADY_APPLIED` 的 `state: 'applied'`）。
- 公共错误码：
  - 参数与绑定：`INVALID_DOMAIN`、`INVALID_SCOPE`、`INVALID_ARGS`、`INVALID_ACTION`、`TARGET_NOT_FOUND`、`TARGET_AMBIGUOUS`、`TARGET_DOMAIN_MISMATCH`、`TARGET_APP_MISMATCH`、`BINDING_NOT_FOUND`、`BINDING_INVALID`、`BINDING_STOPPED`、`REBIND_REQUIRED`。
  - 派发前范围与幂等拒绝：`SCOPE_DENIED`、`OPERATION_ALREADY_APPLIED`、`OPERATION_BINDING_MISMATCH`、`RECONCILIATION_REQUIRED`、`REAUTHORIZATION_REQUIRED`、`OPERATION_REJECTED`（兜底）。
  - 执行期：`TARGET_UNAVAILABLE`、`TARGET_IDENTITY_CHANGED`（驱动/Hub 透传）、`TASK_CANCELLED`、`ACTION_FAILED`、`EFFECT_UNKNOWN`、`RESOURCE_LEASE_BUSY`、`RESOURCE_LEASE_INTERRUPTED`；自定义驱动或 Hub 返回的其他错误码保持原值透传。
  - 读回与取消：`OPERATION_NOT_FOUND`。
  - 能力限制说明（`capabilities().limitations`）可含 `DOMAIN_UNAVAILABLE`、`LIMITATION`，不属于派发错误。
- 拒绝操作的读回边界：在操作预留之前被拒绝的 `execute`（如 `BINDING_NOT_FOUND`、`INVALID_ARGS`、`INVALID_ACTION`、`BINDING_STOPPED`、`REBIND_REQUIRED`、`SCOPE_DENIED`）不会写入账本；`readResult(operationId)` 对这类未预留操作返回 `OPERATION_NOT_FOUND`，但 `events({ operationId })` 中会记录一条 `operation_refused` 事件并带 `code`。已完成预留后发生的失败（如 `TARGET_UNAVAILABLE`）可用 `readResult` 读回。
- 公共事件类型（`events()`）：`binding_created`、`operation_refused`、`operation_dispatched`、`operation_completed`、`operation_cancelled`、`operation_failed`、`write_lock_cleanup_refused`、`cancel_requested`、`binding_stopped`、`target_lost`。

## 目标隔离与零误写保证

1. **身份绑定**：`bindTarget` 固定 `targetId` 与 `instanceToken`，计算 64 位十六进制 `identityHash`。焦点切换只改变驱动焦点事件，不影响绑定。
2. **歧义拒绝**：只给 `selector`（标题/位置/应用）且匹配多个目标时返回 `TARGET_AMBIGUOUS`，必须显式传 `targetId`。
3. **关闭重建不复用身份**：`closeTarget` 后重建的同名同位置目标获得新的 `targetId` / `instanceToken`，旧绑定永不指向新目标。
4. **派发前双重检查**：执行前与取得跨进程租约后各检查一次目标存活与实例令牌；失效立即记 `target_lost` 并拒绝派发。
5. **在途关闭立即止损**：驱动在写前挂起期间监听目标关闭与取消信号；目标关闭或取消后不产生任何 `write_applied`，替换目标与其它同名目标保持零写入。
6. **账本与租约**：操作通过 [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs) 的 `operations` 表预留与终结，并用 [mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs) 的 `sdk-target` 作用域租约串行化同一目标的派发；轨迹经 [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs) 落盘，Hub 调用复用 [mcp/hub.mjs](../mcp/hub.mjs) 的 `browser_task` / `desktop_batch` 快路径。

## 合成 fixture 驱动与自定义驱动

`createSyntheticFixtureDriver()` 是 HOST-SAFE-01 的内存驱动：不启动浏览器、不触碰真实桌面、不抢焦点、不注入键鼠、不读写剪贴板。它提供 `addTarget`、`listTargets`、`inspectTarget`、`focusTarget`、`closeTarget`、`getTargetState`、`holdNextAction`、`loseNextReceipt`、`waitForEvent`、`performAction`、`events`、`capabilities` 与 `getDevice`，用于确定性验收与外部样例。`holdNextAction({ delayMs, when: 'before_write' | 'after_write' })` 在写前或写后挂起并监听取消信号/目标关闭（`after_write` 在写入已生效后扣留回执，期间取消或关闭返回 `effect: 'unknown'` / `EFFECT_UNKNOWN` 并发出 `receipt_lost`）；`loseNextReceipt({ mode: 'unknown' | 'throw' })` 使下一次写操作在写入已经生效后丢弃回执（`mode: 'unknown'` 返回 `effect: 'unknown'` 错误结果，`mode: 'throw'` 抛出带 `EFFECT_UNKNOWN` 的异常），并发出 `receipt_lost` 事件，用于复现“已写但回执丢失”的不确定结果。

自定义驱动需实现：`capabilities()`、`listTargets({ domain, app })`、`inspectTarget({ targetId })`、`performAction({ domain, targetId, action, operationId, signal, expectedInstanceToken })`，可选 `getDevice()`、`name`、`synthetic`、`events()`。`performAction` 必须在 `signal` 中止或目标关闭时、任何写入之前返回未派发错误，并返回 `{ ok, effect, result, error }`。

驱动契约假设：驱动返回错误结果时必须以 `effect` 明确报告副作用是否可能已发生（无法确认时返回 `'unknown'`），否则 SDK 默认按 `'not_dispatched'` 记录；取消/中止导致异常时，SDK 假设驱动遵守上述契约并标记 `effect: 'not_dispatched'`。若自定义驱动忽略 `signal` 或在写入后才抛错，SDK 无法从异常本身判断写入已发生，调用方应先核验目标终态。非中止路径的驱动异常按 `effect: 'unknown'`、`unconfirmed: true` 记录。本版选择披露该假设而不把中止异常一律改为 `unknown`，以保留合规驱动取消时的确定性 `TASK_CANCELLED` / `not_dispatched` 语义。

## 中断、回执丢失与重试语义（SDK-04）

- **在途暂停/取消/关闭**：`holdNextAction` 挂起期间目标状态尚未变化；`cancel(bindingId)` / `cancel({ operationId })` 与 `close()` 会中止在途操作并等待结算。挂起在写前的操作返回 `error.code === 'TASK_CANCELLED'`、`effect: 'not_dispatched'`，读回 `state: 'cancelled'`、`completed: false`、`unconfirmed: false`，驱动不产生 `write_applied`，目标 `writeCount` 不变；`cancel` 同时把绑定冻结为 `stopped`，`close()` 把 `bound` 绑定置为 `stopped`。
- **已应用但回执丢失**：写操作已生效后，同 `operationId` 重试被拒绝为 `OPERATION_ALREADY_APPLIED`，不产生新写；`readResult` 与共享同一 `dataDir` 账本的另一 SDK 入口读回原操作 `state: 'applied'`、`effect: 'applied'`、`completed: true`、`unconfirmed: false`。核对原结果后，用新 `operationId` 发起新操作正常执行，驱动中 `write_applied` 每个 `operationId` 恰好一次。
- **未知写入与对账**：写已生效但回执丢失（`loseNextReceipt` 的 `unknown`/`throw` 路径）时，SDK 记录 `state: 'unknown'`、`effect: 'unknown'`、`completed: false`、`unconfirmed: true`、`error.code === 'EFFECT_UNKNOWN'`；同 `operationId` 重试返回 `RECONCILIATION_REQUIRED`、`effect: 'not_dispatched'`、`unconfirmed: true`，保留未知状态且零新写。调用方先 `readResult`（含跨 SDK 入口账本读回）并用新 `operationId` 的只读操作核对目标终态，再发起新的合法写操作；原未知操作仍保留 `unknown`/`unconfirmed: true`。
- **重试确定性矩阵**：

| 原操作状态 | 同 `operationId` 重试结果 | 是否派发/新写 |
| --- | --- | --- |
| `applied` / `effect: 'applied'` | `OPERATION_ALREADY_APPLIED`，`state: 'applied'`，`unconfirmed: false` | 否 / 零新写 |
| `unknown` / `effect: 'unknown'` | `RECONCILIATION_REQUIRED`，`state: 'unknown'`，`unconfirmed: true` | 否 / 零新写 |
| `dispatching` / `cleanup_unverified` | `RECONCILIATION_REQUIRED`，`unconfirmed: true` | 否 / 零新写 |
| `cancelled` 且 `effect: 'not_dispatched'`，绑定已 `stopped` | `BINDING_STOPPED`（预留前拒绝） | 否 / 零新写 |
| `cancelled` 且 `effect: 'not_dispatched'`，对同一目标身份重新绑定 | 允许预留并执行一次 | 是 / 仅一次 |
| `failed`（如 `TARGET_UNAVAILABLE`），原绑定 `rebind_required` | `REBIND_REQUIRED`（预留前拒绝） | 否 / 零新写 |
| `failed`，绑定到不同目标身份 | `OPERATION_BINDING_MISMATCH`（预留前拒绝） | 否 / 零新写 |

## 写意图锁状态机与并发边界

写操作在取得跨进程 `sdk-target` 租约后、真正派发前从磁盘严格校验写意图锁，再 `armWriteLock` 并以原子写入落盘；锁文件位于 `<dataDir>/sdk/write-locks/<intentKey>.json`。锁文件必填字段：`intentKey`（匹配 `/^[a-f0-9]{32}$/` 且等于本次计算值）、`status`、`operationId`、`bindingId`、`identityHash`（64 位十六进制）、`targetId`、`instanceToken`、`domain`（合法域枚举 `browser|desktop|host`）、`action`（`action.type` 必须在 `ACTION_KEYS_BY_TYPE` 自有键内且不得为只读 `read_text`；动作键必须恰好等于该类型的 `ACTION_KEYS_BY_TYPE` 键集，拒绝多余/缺失键）、`selector`（非空非空白）、`actionFingerprint`（`/^fp_[a-f0-9]{32}$/`）、`approvalScope`（`bindingId === lock.bindingId`、`domain === lock.domain`、`writeScope`/`readScope` 全部为非空字符串、`writeScope` 含 `lock.selector` 或合法通配符 `'*'` 且为 `'*'` 时 `selector` 不得为空串/空白）、`executorId`、`createdAt`/`updatedAt`（有效正整数且 `updatedAt >= createdAt`）；重授权后追加 `reauthorizedFrom`、`reauthorizedBindingId`、`reauthorizedOperationId` 与 `reauthorizedBy: { bindingId, operationId, executorId, bindingSeq, at }`，且 `reauthorizedFrom === lock.bindingId`、`reauthorizedBindingId === reauthorizedBy.bindingId`、`reauthorizedOperationId === reauthorizedBy.operationId`、`reauthorizedFrom` 非空且不等于新绑定、`reauthorizedBy.bindingSeq > reauthorizationSeq`；`needs_reauthorization`/`reconciled_applied`/`unresolved` 出现任何残缺或非法 `reauthorized*` 字段同样判 `corruptLock: true`。`bindingSeq` 与 `reauthorizationSeq` 取自 SQLite `state-kernel` `kv_meta` 表事务内持久单调序号（键 `sdk_monotonic_seq`，不新增表/列、不依赖 `Date.now()`），跨实例共享同一 SQLite 仍严格单调；经 `state-kernel.nextMonotonicSeq` 单入口访问，若 `kv_meta` 中该键已存在但值无法解析为正安全整数，严禁重置为 1，而是 fail-closed 抛出 `MONOTONIC_SEQ_CORRUPT`，SDK 侧 `bindTarget` 返回 `RECONCILIATION_REQUIRED`（`corruptLock: true`、`error.reason: 'MONOTONIC_SEQ_CORRUPT'`），读回确认需推进序列时保持原锁不落盘。`readResult` 通过 `originalOperationId`/`reconciledFromOperationId` 保留原 `unknown` 操作的对账脉络。

| `status` | 含义 | 允许的后续动作 |
| --- | --- | --- |
| `unresolved` | 写操作已武装/结果未知，锁保留 | 新 `operationId` 或新绑定一律 `RECONCILIATION_REQUIRED`（`unconfirmed: true`）；只能只读读回对账 |
| `reconciled_applied` | 只读读回确认写入已生效（必须带 `resolution.decision === 'applied'`） | 同写意图再次派发为 `OPERATION_ALREADY_APPLIED`（`state: 'applied'`、`unconfirmed: false`、`corruptLock: false`）；不同写意图不受影响 |
| `needs_reauthorization` | 只读读回确认写入未生效（必须带 `resolution.decision === 'not_dispatched'` 与正整数 `reauthorizationSeq`） | 旧绑定 `REAUTHORIZATION_REQUIRED`；仅新建绑定（`bindingSeq > reauthorizationSeq`，来自 `kv_meta` 持久单调序号）可在租约内消费 |
| `reauthorized` | 新绑定在租约内且 `reserveOperation` 成功后原子消费一次 | 仅绑定到 `(reauthorizedBindingId, reauthorizedOperationId)`：同绑定并发提交另一个 `operationId` 被拦截（`writeCount` 保持 1）；重授权写入成功后锁原子转写为 `reconciled_applied`（不再删除），排队等待租约的并发请求进入租约重读时 100% 被 `OPERATION_ALREADY_APPLIED` 拦截（`writeCount === 1`）；若写入在 `before_write` 取消或非 `unknown` 失败，锁恢复为 `needs_reauthorization` 并推进新 `reauthorizationSeq` |

- 状态迁移只发生在跨进程租约内：`evaluateWriteLock` 早/晚期只读判定绝不提前把 `needs_reauthorization` 落盘改成 `reauthorized`；消费时机在 `reserveOperation` 成功之后、`armWriteLock` 之前。
- `armWriteLock` 为 fail-closed：磁盘上已有非本次操作、非本次授权的锁（`unresolved`、`reconciled_applied`、`needs_reauthorization`、`reauthorized` 或损坏/篡改）时严禁覆写；健康 `reconciled_applied` 返回 `OPERATION_ALREADY_APPLIED`（`state: 'applied'`、`corruptLock: false`），`reauthorized_by_other` 返回 `RECONCILIATION_REQUIRED`（`state: 'rejected'`），其余（含损坏/篡改）返回 `RECONCILIATION_REQUIRED`（`effect: 'not_dispatched'`、`unconfirmed: true`）；`reconciled_applied` 且 `identityHash` 失配时优先判 `corrupt`（`corruptLock: true`）而非 `alreadyApplied`。
- 锁文件读取仅在 `ENOENT` 时视为无锁；其余读取错误、JSON 语法错误与 Schema/枚举校验失败均为 `invalid`，按损坏锁阻断且不静默吞掉。`request` 级拒绝返回统一包含 `executorId`、`traceId`、`hubTraceId`。
- `normalizeAction`（SDK 与合成驱动）用 `Object.hasOwn` 校验动作类型，`toString` / `constructor` / `__proto__` 等原型链键按契约返回结构化 `INVALID_ACTION`，不抛出未捕获 `TypeError`。

## 入口能力矩阵（SDK-02，3×6=18 格）

`sdk/index.mjs` 导出只读常量 `ENTRY_CAPABILITY_MATRIX`，声明 SDK / CLI / MCP × observe / batch / goal / annotate / cancel / query 18 格的离线覆盖状态与缺口，`contractVersion` 保持 `1.1.0`，由 `tests/sdk.test.mjs` 离线断言：

| 能力 | SDK | CLI | MCP |
| --- | --- | --- | --- |
| observe | covered（`execute(read_text)`、`listTargets`、`capabilities`） | missing（CLI 仅运维域） | partial（`browser_task`/`desktop_inspect` 工具存在，真实驱动未离线验证） |
| batch | partial（单次 execute 单动作） | missing | partial（`browser_task`/`desktop_batch`，真实驱动未验证） |
| goal | partial（`capabilities({ goal })` 仅路由建议） | missing | partial（`browser_task`/`desktop_task`，真实模型未验证） |
| annotate | missing | missing | partial（`aap_guide`，真实叠层未验证） |
| cancel | covered（`cancel()` 中止并冻结） | missing | covered（`notifications/cancelled` 中止传播） |
| query | covered（`readResult`/`events`/`listOperations`） | partial（`aap trace`/`aap recipe`，无操作账本查询） | partial（`aap_discover`/`aap_resume`/`aap_trace`，真实下游待验证） |

## 版本与兼容策略（SDK-05）

- **两类版本**：`SDK_VERSION` 来自 [package.json](../package.json)（包/发布版本，当前 `0.1.127`，仅用于展示与发布通道）；`SDK_CONTRACT_VERSION` 是调用方契约版本（当前 `1.1.0`），同时出现在包导出、`sdk.contractVersion` 与 `capabilities().contractVersion`。当前 `1.1.0` 是冻结 v1.0.0 契约的纯增量扩展（新增 `contractVersion` 字段、`SDK_CONTRACT_VERSION`/`checkCallerCompatibility` 导出与 `synthetic-driver` 的回执丢失注入能力）。
- **兼容判定**：`checkCallerCompatibility(callerVersion, sdkVersion?)` 按 SemVer 主/次版本判定：同 major 且调用方 minor ≤ SDK minor 为 `compatible: true`（`reason: 'compatible'`）；major 不同为 `major_mismatch`；调用方 minor 更高为 `caller_requires_newer_minor`；非法版本串为 `invalid_contract_version`（`ok: false`）。同一 major 内只允许新增字段/方法/错误码/事件；删除、重命名或语义破坏必须提升 major 并更新契约夹具与迁移说明。
- **冻结契约与样例**：[sdk/compat/contract-v1.json](../sdk/compat/contract-v1.json) 冻结自 `424d212` 的 v1.0.0 公共表面（导出、方法、字段、域、动作、驱动方法、错误码与事件类型）；[sdk/compat/legacy-caller-v1.mjs](../sdk/compat/legacy-caller-v1.mjs) 与 [sdk/compat/ad-adapter-sample-v1.mjs](../sdk/compat/ad-adapter-sample-v1.mjs) 是仅使用冻结 v1.0.0 表面字段/方法的旧版调用方与 AD 风格适配样例，在当前 1.1.0 SDK 上通过；[sdk/compat/contract-v2-breaking.json](../sdk/compat/contract-v2-breaking.json) 声明了不兼容的 v2.0.0 契约，回归测试验证版本检查与表面检查能在升级前检出缺失入口/方法/字段/错误码。`checkContractSurface` 为 fail-closed：契约缺少 `schemaVersion`/`contractVersion`/必需 `surface` 组或 `package` 声明时返回 `ok: false`，仅 `declaredIncompatible: true` 的负向夹具允许部分列出（仍逐项报告缺失表面项）。
- **迁移示例（假设未来 v2.0.0）**：若未来按 v2 夹具把 `sdk.execute` 改名为 `sdk.executeAction`、新增 `createAapSdkV2` 导出与 `capabilities().budget` 字段，调用方应先调用 `checkCallerCompatibility('2.0.0')` 确认 SDK 契约 major 为 2，再按迁移说明把 `sdk.execute(bindingId, req)` 替换为 `sdk.executeAction(bindingId, req)`、把入口改为 `createAapSdkV2` 并处理 `capabilities().budget`；`contract-v2-breaking.json` 仅为提前检测夹具，当前 SDK 未实现 v2 API。
- **不支持矩阵**：

| 项目 | 当前状态 | 说明 |
| --- | --- | --- |
| 同 major 内离线兼容升级 | 支持（已测） | 冻结 v1.0.0 夹具 + 旧版调用方/AD 样例在当前 `1.1.0` 上原样通过；本地 `npm pack` tarball 离线安装→升级→回滚样例见下文（离线模拟） |
| 跨 major（1.x ↔ 2.x）兼容 | 不支持 | 版本检查返回 `major_mismatch`，表面检查列出缺失项；v2 未实现 |
| 真实发布通道旧版→新版升级/回滚/热切 | 未实测（待验证/待授权） | 本切片新增本地 `npm pack` tarball 离线模拟样例，但无已发布旧版安装包与真实发布通道；`scripts/aap-bundle.mjs` 暂未纳入 `sdk/` |
| 非导出包子路径（如 `agent-automation-platform/sdk/compat/...`） | 不支持 | `exports` 仅暴露 `.`、`./sdk`、`./package.json`，其余子路径被 Node 以 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝；`sdk/compat/*` 仅为仓库内夹具/样例，不是公共导入入口 |
| 非 Node 运行时或 Node < 22.18.0 | 不支持 | 依赖 `node:*` 与内置 SQLite 能力，见 `package.json` 的 `engines` |
| 真实浏览器/桌面驱动适配 | 未实现 | 仅内置合成 fixture 驱动，遵守 HOST-SAFE-01 |
| 跨设备/多机账本共享与租约 | 未验证 | 账本与租约按本机数据目录/跨进程文件租约工作 |

## 独立项目离线安装、兼容升级与回滚样例（SDK-01 / SDK-05）

离线样例由 [scripts/okr-sdk-install-sample.mjs](../scripts/okr-sdk-install-sample.mjs) 驱动，全程不联网、不发布 registry、不触碰真实全局 npm 缓存（使用临时 `npm_config_cache` 与临时项目目录，符合 HOST-SAFE-01）：`app.mjs` 只通过包名 `agent-automation-platform/sdk` 消费公共入口；`contract-check.mjs` 另通过 `require.resolve('agent-automation-platform/package.json')` 定位已安装包后，按已安装包内路径读取 `sdk/compat/contract-v1.json`、`sdk/compat/contract-v2-breaking.json` 并加载 `sdk/compat/compat.mjs` 做冻结表面校验（仅仓库内冻结夹具读取，不是公共导入入口）。

```sh
node scripts/okr-sdk-install-sample.mjs --out <仓库外路径>.json
node --test tests/okr-sdk-install-sample.test.mjs
```

流程与判定（18 个步骤，全部 `exitCode=0` 且 `ok=true` 才算通过，任一失败即 fail-closed 返回非 0）：

1. **本地打包**：在临时暂存目录仅复制 [package.json](../package.json) 与 `PACKAGE_FILES` 白名单（[package.json](../package.json) `files` 最小闭包：`sdk/`、`mcp/hub.mjs`、`mcp/shared/` 运行所需模块，共 23 项），不复制 gitignored 的 `dist/`、`node_modules/` 等，然后执行 `npm pack --offline --ignore-scripts` 生成当前 `v1.1.0` 契约 tarball；并用 `tar -tzf` 校验文件集精确等于必需闭包（`package.json` + 23 项 = 24 个文件），缺任一文件或出现额外文件均 fail-closed。因此 tarball 的 sha256/字节数与是否执行过 `pnpm run build`、工作区是否存在 `dist/` 无关，可复现。
2. **离线模拟 v1.0.0 基线包**：从当前源码复制同一白名单快照到临时暂存目录，固定 `SDK_CONTRACT_VERSION = '1.0.0'`、包版本追加 `-sim-v1` 后本地打包，同样校验精确 24 文件；这是**离线模拟**旧版包，不是真实已发布安装包。
3. **离线安装与独立项目调用**：在空临时项目 `npm install --offline --no-save` 基线 tarball，复制样例调用方（`app.mjs`、`contract-check.mjs`、`legacy-caller-v1.mjs`）并记录其 SHA-256；`app.mjs` 通过 `agent-automation-platform/sdk` 完成 `capabilities → listTargets → bindTarget → read_text/set_text/click → readResult → events → cancel/停止后 BINDING_STOPPED → close`；`legacy-caller-v1.mjs` 原样通过；`contract-check.mjs` 确认安装包版本、契约版本 `1.0.0`、冻结 v1 表面零缺口。
4. **兼容升级（不改调用代码）**：离线安装当前 tarball 覆盖升级到 `1.1.0`；重新计算调用方 SHA-256 与基线完全一致；旧版 `legacy-caller-v1.mjs` 与新 `app.mjs` 原样通过；`contract-check.mjs` 确认 `v1Compatibility.compatible === true`、`v1Surface.ok === true`。
5. **v2 破坏性变更提前检测**：升级后用 [sdk/compat/contract-v2-breaking.json](../sdk/compat/contract-v2-breaking.json) 调用已安装包内的校验逻辑，确认 `checkCallerCompatibility('2.0.0')` 返回 `compatible: false`、`reason: 'major_mismatch'`，且表面检查列出 `entryExports.createAapSdkV2`、`sdkMethods.executeAction`、`capabilityFields.budget`、`errorCodes.OP_DUPLICATE` 四项缺口；不安装、不实现 v2 API。
6. **回滚**：再次离线安装基线 tarball，确认安装包与契约版本回到 `1.0.0`，旧版 `legacy-caller-v1.mjs` 与新 `app.mjs` 原样通过，调用方 SHA-256 仍与基线一致；最后清理临时工作区（项目、cache、pack 产物、基线暂存）。

实测（2026-12-21，离线模拟，已同步 `origin/main`）：当前 tarball `sha256=da3fadd4335b77e673344b68e9b5bdde065885ffef705ef7002a372f20e8c3df`（134763 字节，24 文件），基线模拟包 `sha256=940c090982326d0a863dd4ebf84047e4e121aa83a6a42a6531470ced10452121`（134766 字节，24 文件）；在含 `dist/` 的已构建 worktree 与干净 HEAD 检出上重跑得到相同 sha256/字节数。18/18 步骤通过、全部结论为真；`node --test tests/okr-sdk-install-sample.test.mjs` 9 pass / 0 fail（含额外文件/缺文件校验、`dist/` 不影响 tarball 可复现性、升级破坏旧调用方、v2 未提前检测、回滚安装失败与 CLI 参数等 fail-closed 用例）。红阶段先写测试、实现前运行该测试返回退出码 1（`0 pass / 1 fail`，因 `scripts/okr-sdk-install-sample.mjs` 尚不存在而模块加载失败）。

**诚实披露与残余缺口**：
- 本样例是**离线模拟**：仅使用本地 `npm pack` 生成的 tarball、空临时项目与临时 `npm_config_cache`，不访问 registry、不联网、不改真实全局 npm 缓存、不发布任何包。
- v1.0.0 基线包由当前源码复制后仅修改契约版本常量与 `-sim-v1` 包版本得到，不是真实发布的旧版包。
- 真实发布通道（npm/GitHub Release）的旧版→新版升级、回滚与热切实测仍**待验证、待授权**；本样例不代表真实发布通道已通过。
- v2.0.0 仅通过 `contract-v2-breaking.json` 做安装前检测，v2 API 未实现、未安装；仅验证合成 fixture 驱动，真实浏览器/桌面驱动与跨平台 npm 差异未验证。

## 首版边界

- 真实驱动适配：首版仅内置合成 fixture 驱动；真实浏览器/桌面驱动适配器未实现，属于后续缺口（本切片遵守 HOST-SAFE-01，不触碰真实桌面、焦点、键鼠或剪贴板）。
- SDK-05 升级/回滚/热切实测：离线契约夹具、旧版调用方样例与兼容/不兼容版本检测已建立（见“版本与兼容策略”）；本地 `npm pack` tarball 的离线安装→兼容升级→v2 提前检测→回滚模拟样例已建立（见“独立项目离线安装、兼容升级与回滚样例”，仍属离线模拟）。真实发布通道（npm/GitHub Release 安装包）旧版→新版升级、回滚与热切实测未进行，标为待验证/待授权。`scripts/aap-bundle.mjs` 暂未纳入 `sdk/` 打包，需先明确平台包与 MCP 组件的打包依赖关系再补齐实测。
- 包导出边界：`package.json` 的 `exports` 仅暴露 `.`、`./sdk` 与 `./package.json`，包名导入只允许这两个入口与包清单；未列出的包子路径会被 Node 以 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝。仓库内的兼容样例（`sdk/compat/*.mjs`）通过包名自引用 `agent-automation-platform/sdk` 验证导出入口；外部消费者如需其他入口应显式扩展 `exports`。
- 读操作账本状态为 `completed` / `not_dispatched`；写操作状态为 `applied` / `applied`。无法确认效果时状态为 `unknown`、`unconfirmed: true`，调用方应先核验目标终态再决定是否重试。
- SDK 公开错误码与事件字段属于公共契约，变更需同步更新本文档、[skills/aap/SKILL.md](../skills/aap/SKILL.md) 与 [tests/sdk.test.mjs](../tests/sdk.test.mjs)。

## 验证

```sh
node --test tests/sdk.test.mjs
node scripts/run-node-test.mjs tests/sdk.test.mjs
node sdk/compat/legacy-caller-v1.mjs
node sdk/compat/ad-adapter-sample-v1.mjs
node scripts/okr-sdk-install-sample.mjs --out <仓库外路径>.json
node --test tests/okr-sdk-install-sample.test.mjs
pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness
```
