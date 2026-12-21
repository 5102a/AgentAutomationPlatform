# 公共 SDK

AAP 公共 SDK 为外部应用提供稳定、零第三方依赖的编程入口：查询能力、绑定浏览器 / 桌面 / 宿主目标、在范围内执行无害动作、读回账本与轨迹，以及停止绑定并拒绝停止后的新派发。入口为 [sdk/index.mjs](../sdk/index.mjs)，通过包导出 `agent-automation-platform/sdk`（或根入口 `agent-automation-platform`）加载；内置合成 fixture 驱动位于 [sdk/synthetic-driver.mjs](../sdk/synthetic-driver.mjs)，回归测试位于 [tests/sdk.test.mjs](../tests/sdk.test.mjs)。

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

`createAapSdk({ driver, dataDir, env, dbPath })` 返回：

| 方法 | 说明 |
| --- | --- |
| `capabilities({ domain, goal })` | 返回驱动与平台能力、支持的操作列表、限制说明、Hub 工具清单与 `classifyTaskRoute` 路由建议。 |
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
- 同一 `operationId` 已应用后重放：`error.code === 'OPERATION_ALREADY_APPLIED'`，零新写。
- 选择器匹配到多个同名同位置目标：`error.code === 'TARGET_AMBIGUOUS'`，返回候选列表，不按焦点自动挑选。
- 原目标消失（执行前或执行中）：首次派发返回 `error.code === 'TARGET_UNAVAILABLE'`、`requiresRebind: true`、`effect: 'not_dispatched'`，绑定转为 `rebind_required`；此后再次派发返回 `REBIND_REQUIRED`、`requiresRebind: true`，不预留操作也不派发。必须重新 `bindTarget`。
- 停止后新派发：`error.code === 'BINDING_STOPPED'`；在途动作被取消时返回 `error.code === 'TASK_CANCELLED'`、`effect: 'not_dispatched'`，读回为 `state: 'cancelled'`、`completed: false`、`unconfirmed: false`。`close()` 会把当前 `bound` 绑定置为 `stopped`（已是 `rebind_required` 或 `stopped` 的绑定保持不变），并等待在途操作结算。
- 公共错误码：
  - 参数与绑定：`INVALID_DOMAIN`、`INVALID_SCOPE`、`INVALID_ARGS`、`INVALID_ACTION`、`TARGET_NOT_FOUND`、`TARGET_AMBIGUOUS`、`TARGET_DOMAIN_MISMATCH`、`TARGET_APP_MISMATCH`、`BINDING_NOT_FOUND`、`BINDING_INVALID`、`BINDING_STOPPED`、`REBIND_REQUIRED`。
  - 派发前范围与幂等拒绝：`SCOPE_DENIED`、`OPERATION_ALREADY_APPLIED`、`OPERATION_BINDING_MISMATCH`、`RECONCILIATION_REQUIRED`、`OPERATION_REJECTED`（兜底）。
  - 执行期：`TARGET_UNAVAILABLE`、`TARGET_IDENTITY_CHANGED`（驱动/Hub 透传）、`TASK_CANCELLED`、`ACTION_FAILED`、`EFFECT_UNKNOWN`、`RESOURCE_LEASE_BUSY`、`RESOURCE_LEASE_INTERRUPTED`；自定义驱动或 Hub 返回的其他错误码保持原值透传。
  - 读回与取消：`OPERATION_NOT_FOUND`。
  - 能力限制说明（`capabilities().limitations`）可含 `DOMAIN_UNAVAILABLE`、`LIMITATION`，不属于派发错误。
- 拒绝操作的读回边界：在操作预留之前被拒绝的 `execute`（如 `BINDING_NOT_FOUND`、`INVALID_ARGS`、`INVALID_ACTION`、`BINDING_STOPPED`、`REBIND_REQUIRED`、`SCOPE_DENIED`）不会写入账本；`readResult(operationId)` 对这类未预留操作返回 `OPERATION_NOT_FOUND`，但 `events({ operationId })` 中会记录一条 `operation_refused` 事件并带 `code`。已完成预留后发生的失败（如 `TARGET_UNAVAILABLE`）可用 `readResult` 读回。

## 目标隔离与零误写保证

1. **身份绑定**：`bindTarget` 固定 `targetId` 与 `instanceToken`，计算 64 位十六进制 `identityHash`。焦点切换只改变驱动焦点事件，不影响绑定。
2. **歧义拒绝**：只给 `selector`（标题/位置/应用）且匹配多个目标时返回 `TARGET_AMBIGUOUS`，必须显式传 `targetId`。
3. **关闭重建不复用身份**：`closeTarget` 后重建的同名同位置目标获得新的 `targetId` / `instanceToken`，旧绑定永不指向新目标。
4. **派发前双重检查**：执行前与取得跨进程租约后各检查一次目标存活与实例令牌；失效立即记 `target_lost` 并拒绝派发。
5. **在途关闭立即止损**：驱动在写前挂起期间监听目标关闭与取消信号；目标关闭或取消后不产生任何 `write_applied`，替换目标与其它同名目标保持零写入。
6. **账本与租约**：操作通过 [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs) 的 `operations` 表预留与终结，并用 [mcp/shared/cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs) 的 `sdk-target` 作用域租约串行化同一目标的派发；轨迹经 [mcp/shared/trace-engine.mjs](../mcp/shared/trace-engine.mjs) 落盘，Hub 调用复用 [mcp/hub.mjs](../mcp/hub.mjs) 的 `browser_task` / `desktop_batch` 快路径。

## 合成 fixture 驱动与自定义驱动

`createSyntheticFixtureDriver()` 是 HOST-SAFE-01 的内存驱动：不启动浏览器、不触碰真实桌面、不抢焦点、不注入键鼠、不读写剪贴板。它提供 `addTarget`、`listTargets`、`inspectTarget`、`focusTarget`、`closeTarget`、`getTargetState`、`holdNextAction`、`waitForEvent`、`performAction`、`events`、`capabilities` 与 `getDevice`，用于确定性验收与外部样例。

自定义驱动需实现：`capabilities()`、`listTargets({ domain, app })`、`inspectTarget({ targetId })`、`performAction({ domain, targetId, action, operationId, signal, expectedInstanceToken })`，可选 `getDevice()`、`name`、`synthetic`、`events()`。`performAction` 必须在 `signal` 中止或目标关闭时、任何写入之前返回未派发错误，并返回 `{ ok, effect, result, error }`。

驱动契约假设：驱动返回错误结果时必须以 `effect` 明确报告副作用是否可能已发生（无法确认时返回 `'unknown'`），否则 SDK 默认按 `'not_dispatched'` 记录；取消/中止导致异常时，SDK 假设驱动遵守上述契约并标记 `effect: 'not_dispatched'`。若自定义驱动忽略 `signal` 或在写入后才抛错，SDK 无法从异常本身判断写入已发生，调用方应先核验目标终态。非中止路径的驱动异常按 `effect: 'unknown'`、`unconfirmed: true` 记录。本版选择披露该假设而不把中止异常一律改为 `unknown`，以保留合规驱动取消时的确定性 `TASK_CANCELLED` / `not_dispatched` 语义。

## 首版边界

- 真实驱动适配：首版仅内置合成 fixture 驱动；真实浏览器/桌面驱动适配器未实现，属于后续缺口（本切片遵守 HOST-SAFE-01，不触碰真实桌面、焦点、键鼠或剪贴板）。
- SDK-05 升级/回滚/热切实测：未开始；首版未验证跨版本升级、回滚与热切，`scripts/aap-bundle.mjs` 暂未纳入 `sdk/` 打包，需先明确平台包与 MCP 组件的打包依赖关系再补齐实测。
- 包导出边界：`package.json` 的 `exports` 仅暴露 `.`、`./sdk` 与 `./package.json`，包名导入只允许这两个入口与包清单；未列出的包子路径会被 Node 以 `ERR_PACKAGE_PATH_NOT_EXPORTED` 拒绝。仓内无包名自引用，现有代码不受影响；外部消费者如需其他入口应显式扩展 `exports`。
- 读操作账本状态为 `completed` / `not_dispatched`；写操作状态为 `applied` / `applied`。无法确认效果时状态为 `unknown`、`unconfirmed: true`，调用方应先核验目标终态再决定是否重试。
- SDK 公开错误码与事件字段属于公共契约，变更需同步更新本文档、[skills/aap/SKILL.md](../skills/aap/SKILL.md) 与 [tests/sdk.test.mjs](../tests/sdk.test.mjs)。

## 验证

```sh
node scripts/run-node-test.mjs tests/sdk.test.mjs
pnpm run build && pnpm run check && pnpm run check:docs && pnpm run check:harness
```
