# KR1.2 业务场景回放与未知写入零重放（WEB-07）离线基线

本文定义 `AAP-OKR-BUSINESS-REPLAY-01` 离线合成基线的口径、场景与 fail-closed 门禁。目标是在不启动真实 Chrome、真实扩展、真实登录态或真实模型的前提下，用进程内假 DOM 与 `127.0.0.1` 回环 HTTP 夹具驱动真实的 Hub、配方快路径、`browser_batch` handler、页面内定位/解析器与状态账本，验证：

1. 含文件选择/上传、提交与状态回查的业务流可沿确定性配方快路径执行，成功写入只产生一次副作用，同参数重放被 `OPERATION_ALREADY_APPLIED` 阻断；
2. 回执丢失后账本进入 `unknown`，同参数自动重放 0 次（返回 `RECONCILIATION_REQUIRED`，后端副作用与 `browser_batch` 派发均不增加），经 `aap_resume reconcile_confirm` 确认后才恢复幂等保护；
3. 控件变化（selector 仍在但语义不匹配）fail-closed 为 `BATCH_TARGET_CHANGED` 且 `effect=not_dispatched`，替换控件后语义复验成功并上报 `driftDetected`，多匹配保持 `BATCH_TARGET_AMBIGUOUS`；
4. 裸坐标配方（`pointer_click`、无 selector 的 `tap`，以及由 trace 编译出的含裸坐标步骤的配方）不得升格为 `browser_batch` 确定性回放：无回退时返回 `RECIPE_UNSAFE_COORDINATE_STEP` 且零派发，有回退时只允许 L2 回退一次并保持 `browser_batch` 零派发；
5. 证据 JSON 被篡改（重放计数、副作用守恒、坐标升格标记、场景/探针缺失、门禁/清理字段等）时 `--analyze` 非 0 退出。

- 入口脚本：[scripts/okr-business-replay-baseline.mjs](../../scripts/okr-business-replay-baseline.mjs)
- 回归测试：[tests/okr-business-replay-baseline.test.mjs](../../tests/okr-business-replay-baseline.test.mjs)，已登记在 [package.json](../../package.json) 的 `test` 列表中。
- 复用实现：[mcp/hub.mjs](../../mcp/hub.mjs)、[mcp/shared/hub-stdio.mjs](../../mcp/shared/hub-stdio.mjs)、[mcp/browser_task/direct-tools.mjs](../../mcp/browser_task/direct-tools.mjs)、[mcp/browser_task/browser-batch.mjs](../../mcp/browser_task/browser-batch.mjs)、[mcp/shared/state-kernel.mjs](../../mcp/shared/state-kernel.mjs)、[mcp/shared/recipe-compiler.mjs](../../mcp/shared/recipe-compiler.mjs)。

## 范围与边界（诚实披露）

- 本基线**只运行离线合成夹具**，不是真实站点、真实 Chrome/扩展/Native Host、真实登录态或真实模型 SLA。
- 假 DOM 与假页面（`createFakeDom` / `makeFakePage` / `makeSession`）沿用 [browser-recipe-drift-reentry.test.mjs](../../mcp/browser_task/browser-recipe-drift-reentry.test.mjs) 的进程内夹具方式，并扩展记录 `DOM.setFileInputFiles` / `Runtime.callFunctionOn` 调用；仅 MCP SDK `McpServer` 与 `stagehand-native-client.mjs` 传输层被 `registerHooks` 桩替换，其余 `hub`、`tryBrowserRecipeFastPath`、`registerDirectBrowserTools`、`runBrowserBatch`、`inspectOrSet`、`openStateKernel`、`aap_recipe`、`aap_resume` 均为真实模块路径。
- 文件上传场景验证了真实 `buildUploadLocatorExpression` 与 CDP 调用序列（假页面记录 `DOM.setFileInputFiles` 的绝对临时文件路径和 `input`/`change` 事件调度），但**没有向真实文件输入框传输文件内容**；上传文件仅是临时目录中的合成文本文件，提交时只回传文件路径基名与数量。
- 回环服务器只监听 `127.0.0.1:0` 临时端口；L2 `browser_task` 下游在坐标回退探针中是进程内桩响应，不调用真实模型或外网。
- 脚本依赖 `zod`（经 `mcp/browser_task` 依赖解析）与仓库内真实模块；依赖缺失会 fail-closed 非 0 退出，不静默跳过场景。本次交付未运行全量 `pnpm test`、`test:mcp-unit` 或真实浏览器回归。
- `mcp/shared/recipe-compiler.mjs` 的 `compileRecipeArtifactFromTraceEvents` 仍会把 `pointer_click` 裸坐标步骤编入候选配方，且对纯坐标 trace 返回 `quality.promotionEligible=true`。本基线如实记录编译结果（`traceCompiledRecipe.compilerStepOps` / `compilerPromotionEligible`），负向探针证明的是确定性回放门（`tryBrowserRecipeFastPath`）拒绝将其升格为 `browser_batch` 执行，而不是编译器会剥离裸坐标步骤。
- 本地 SQLite 状态库属于可信本机状态；证据完整性由 `--analyze` 校验与账本幂等约束承担，不防御可任意改写本机数据库文件的恶意本机进程。

## 场景

### `orderFormUploadSubmit`

回环服务器提供 `POST /api/order`（接收 `{name, files}` 并记录订单）与 `GET /api/order/status?operationId=`（状态回查）。DOM 表单包含 `#name`（placeholder `姓名`）、`#attachment`（`type=file`，`aria-label=附件`）与 `#submit` 按钮。

配方 `order-form-upload-submit` 步骤：`fill #name`（语义 target `role=textbox, placeholder=姓名`）→ `upload #attachment`（`files: ['{{file}}']`）→ `click #submit` → `read #status contains 已下单`，并带 `url_prefix` 断言指向 `/confirm`。

执行序列：

1. 正常路径：`file` 渲染为临时目录合成文件的绝对路径，一次订单写入，订单记录含 `Alice` 与上传文件基名；账本 `applied`，`aap_resume status` 与后端 `GET /api/order/status` 一致；
2. 已应用重放：同参数再次调用返回 `OPERATION_ALREADY_APPLIED`，订单数与 `browser_batch` 派发数均不变；
3. 回执丢失：服务器模式切换为 `dropAfterApply`，服务器写入 `Bob` 订单后销毁连接；账本进入 `unknown`，后端回查已 `applied`；
4. 未知写入自动重放：同参数再次调用在 Hub 账本闸门即被 `RECONCILIATION_REQUIRED` 阻断，`autoReplayCount=0`（后端订单数不增、派发数不增）；
5. 篡改对账输入：`reconcile_confirm` 传入非法 `confirmedEffect` 返回 `INVALID_ARGS` 且账本仍为 `unknown`，对不存在 `operationId` 返回 `OPERATION_NOT_FOUND`；
6. 人工/协调者对账确认 `applied` 后再次同参数调用仍返回 `OPERATION_ALREADY_APPLIED`，副作用不再增加。

### `controlDriftReverify`

复用相同回环订单服务器与表单（无上传）。配方 `order-control-drift-reverify` 含 `fill #name`、`click #submit`、`read #status` 与 `url_prefix` 断言。

1. 原 `#name` 仍存在但 placeholder 改为 `公司`，并插入同 placeholder `姓名` 的诱饵 `#name-decoy`；调用返回 `BATCH_TARGET_CHANGED`、`effect=not_dispatched`，订单数为 0、诱饵值保持空、账本为 `not_dispatched`，保留确定性 `operationId`；
2. 移除旧控件与诱饵，新增 `#name-new`（placeholder `姓名`）；同参数重试成功一次并复用同一 `operationId`，返回 `driftDetected` 记录 `{stepIndex: 1, op: 'fill', oldSelector: '#name', resolvedSelector: '#name-new'}`，fill 回执含 `matchedBy=semantic` 与 `resolvedSelector=#name-new`；
3. 已应用重放被 `OPERATION_ALREADY_APPLIED` 阻断；
4. 两个可见同语义输入（`#name-new`、`#name-dup`）时返回 `BATCH_TARGET_AMBIGUOUS`、`effect=not_dispatched`，订单数不变。

### 负向探针 `negativeProbes.coordinatePromotion`

保存并由 `browser_task` 调用以下配方：

- `raw-coordinate-click`（`pointer_click`）：`fallbackToL2:false` 返回 `RECIPE_UNSAFE_COORDINATE_STEP`、`effect=not_dispatched`、无 `operationId`，`browser_batch`/L2 均 0 次；`fallbackToL2:true` 返回 `executionPath=l2_after_recipe_fallback`、`recipeFallback.reason=RECIPE_UNSAFE_COORDINATE_STEP`，L2 调用 1 次、`browser_batch` 0 次；同参数重放返回 `OPERATION_ALREADY_APPLIED`，L2 调用仍为 1 次。
- `raw-coordinate-tap`（无 selector 的 `tap`）：`fallbackToL2:false` 拒绝，`browser_batch` 0 次。
- 由 `compileRecipeArtifactFromTraceEvents` 编译的含 `pointer_click` + `read` 步骤配方：`fallbackToL2:false` 仍被 `RECIPE_UNSAFE_COORDINATE_STEP` 拒绝，`browser_batch` 0 次。

`summary.coordinatePromotionBlocked` 只有在上述探针全部拒绝且所有 `browser_batch` 派发计数为 0 时才为 `true`。

### 负向探针 `negativeProbes.replay` 与 `negativeProbes.tamper`

- `negativeProbes.replay` 汇总已应用重放、未知写入零重放、对账后重放、控件漂移后重放与多匹配拒绝的期望；任一失败即门禁失败。
- `negativeProbes.tamper` 在内存中克隆基线证据并施加固定 22 类篡改（删除场景、重放计数非 0、未知重放未阻断、对账非法输入被接受、副作用泄漏、坐标升格未阻断或派发非 0、trace 编译配方未拒绝、缺失负向探针/限制、门禁/清理字段篡改、schema 版本/commit/时间戳篡改、外网或模型请求计数被改等），每类都必须被 `validateBaselineDocument` 拒绝；`--analyze` 对 `cases` 的数量与固定 id 集合做精确校验，不接受任意 15 条占位记录。

## CLI 与门禁

```sh
node scripts/okr-business-replay-baseline.mjs --out <仓库外路径>/business-replay-baseline.json
node scripts/okr-business-replay-baseline.mjs --analyze <仓库外路径>/business-replay-baseline.json
node scripts/okr-business-replay-baseline.mjs --help
node --test tests/okr-business-replay-baseline.test.mjs mcp/browser_task/browser-recipe-drift-reentry.test.mjs
```

- `--out` 必填且必须解析到仓库外；仓库内路径、缺值、未知参数、`--analyze` 与 `--out` 同用均按 `UsageError` 返回退出码 2。
- 门禁失败（任一场景检查、负向探针或 `validateBaselineDocument` 校验失败）时脚本以退出码 1 结束，并且**不写**证据文件。
- `--analyze` 只读校验已有证据；文件不可读、非 JSON 或校验失败返回非 0（当前为 2），并对篡改/样本缺失/畸形输入 fail-closed。
- `gate.ok` 为 `true` 且校验通过后才通过 `mkdir` + `writeFile` 直接写入证据 JSON（非临时文件 + rename 的原子替换；写入失败返回退出码 1，含 `schemaVersion`、`taskId`、`generatedAt`、`commit`/`commitInfo`、`environment`、`scenarios`、`negativeProbes`、`summary`、`cleanup`、`gate` 与 `limitations`）。

## 关键校验不变量

- `commit` 为 40 位小写十六进制且等于 `commitInfo.sha`；`commitInfo.dirty` 如实记录运行工作树状态（测试可在脏工作树运行，不据此误判；提交后重跑证据会记录干净状态）。
- 回执丢失响应的 `lostReceipt.errorCode` 固定记录为 `null`：真实 `browser_batch` 在传输中断分支未携带分类错误码，该分支以 `effect='unknown'`、账本 `unknown`、后端回读 `applied` 与零自动重放共同判定；validator 明确要求该字段为 `null`，防止伪造错误码混入。
- `environment.syntheticOnly=true`、`externalNetworkRequests=0`、`modelRequests=0`、`realBrowserUsed=false`、`realChromeExtensionUsed=false`、`realModelUsed=false`、`loopbackOnly=true`、`loopbackServersClosed=true`、`realFileContentTransferred=false`。
- 两个场景的 `autoReplayCount` 与 `summary.autoReplayCount` 必须为 0；每个重放/未知写入的副作用计数与派发计数必须守恒；`driftFailure.orderCountAfter === orderCountBefore`。
- `negativeProbes.replay`、`negativeProbes.coordinatePromotion`、`negativeProbes.tamper` 的 `rejected` 必须全部为 `true`；`summary.coordinatePromotionBlocked=true`、`summary.allNegativeProbesRejected=true`。
- `cleanup.ok=true`、`cleanup.absent=true`、`cleanup.residue=[]`、`cleanup.errors=[]`、`cleanup.loopbackServersClosed=true`、`cleanup.mockSessionFactoryCleared=true`；运行结束会删除全部临时目录并复查不存在，关闭全部回环服务器并清除 mock session 全局。
- 证据 `negativeProbes.tamper.cases` 固定为 22 条，数量、固定 id 集合（与脚本 `TAMPER_MUTATION_IDS` 一致）均精确校验且每条 `rejected=true`；缺失或畸形任何必需字段都会让 `validateBaselineDocument` 返回 `ok:false` 并附带失败清单。

## 证据与复验

仓库外权威证据由入口脚本 `--out` 生成（例如 bot home 的 `okr-evidence` 目录），不要把证据写入工作树；复验时先跑 `--analyze`，再按需重跑回归测试与静态门禁 `pnpm run build`、`pnpm run check`、`pnpm run check:docs`、`pnpm run check:harness`。证据哈希与真实退出码以交付回执和实际运行结果为准。
