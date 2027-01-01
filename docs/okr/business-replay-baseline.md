# KR1.2 业务场景回放与未知写入零重放（WEB-07）离线基线

本文定义 `AAP-OKR-BUSINESS-REPLAY-01` 离线合成基线（证据 `schemaVersion: 2`）的口径、场景与 fail-closed 门禁。目标是在不启动真实 Chrome、真实扩展、真实登录态或真实模型的前提下，用进程内假 DOM 与 `127.0.0.1` 回环 HTTP 夹具驱动真实的 Hub、配方快路径、`browser_batch` handler、页面内定位/解析器与状态账本，验证：

1. 两个业务场景（文件上传+提交+状态回查；控件漂移+复验）沿确定性配方快路径执行，写入只产生一次副作用，同参数重放被 `OPERATION_ALREADY_APPLIED` 阻断；
2. 回执丢失后账本进入 `unknown`，同参数自动重放 0 次（返回 `RECONCILIATION_REQUIRED`，后端副作用与 `browser_batch` 派发均不增加），经可信 `statusUrl` GET 权威确认或 `aap_resume reconcile_confirm` 后才恢复幂等保护；
3. 控件变化（selector 仍在但语义不匹配）fail-closed 为 `BATCH_TARGET_CHANGED` 且 `effect=not_dispatched`，替换控件后语义复验成功并上报 `driftDetected`，多匹配保持 `BATCH_TARGET_AMBIGUOUS`；
4. 固定 15×10 零模型回放矩阵（15 个配方 × 10 次，共 150 次）全部通过且 0 次 L2 回退、0 次模型请求；
5. 裸坐标配方（`pointer_click`、无 selector 的 `tap` 及 trace 编译出的含裸坐标步骤配方）不得升格为 `browser_batch` 确定性回放；
6. 漂移回退探针验证三态对账（planned/dispatched/verified）与 L2 桩重定位/拒绝/丢回执；意图契约探针（schema 1，6 个边界）验证版本、参数、期望结果、漂移熔断与副作用边界；
7. 证据 JSON 被篡改时 `validateBaselineDocument` 与 `--analyze` 均 fail-closed 拒绝。

- 入口脚本：[scripts/okr-business-replay-baseline.mjs](../../scripts/okr-business-replay-baseline.mjs)
- 回归测试：[tests/okr-business-replay-baseline.test.mjs](../../tests/okr-business-replay-baseline.test.mjs)（5 个测试），已登记在 [package.json](../../package.json) 的 `test` 列表中。
- 复用实现：[mcp/hub.mjs](../../mcp/hub.mjs)、[mcp/shared/hub-stdio.mjs](../../mcp/shared/hub-stdio.mjs)、[mcp/shared/recipe-compiler.mjs](../../mcp/shared/recipe-compiler.mjs)。

## 范围与边界（诚实披露）

- 本基线**只运行离线合成夹具**，不是真实站点、真实 Chrome/扩展/Native Host、真实登录态或真实模型 SLA。
- 假 DOM 与假页面（`createFakeDom` / `makeFakePage` / `makeSession`）沿用 [browser-recipe-drift-reentry.test.mjs](../../mcp/browser_task/browser-recipe-drift-reentry.test.mjs) 的进程内夹具方式，并扩展记录 `DOM.setFileInputFiles` / `Runtime.callFunctionOn` 调用；仅 MCP SDK `McpServer` 与 `stagehand-native-client.mjs` 传输层被 `registerHooks` 桩替换，其余 `hub`、`tryBrowserRecipeFastPath`、`registerDirectBrowserTools`、`runBrowserBatch`、`inspectOrSet`、`openStateKernel`、`aap_recipe`、`aap_resume` 均为真实模块路径。
- 文件上传场景验证了真实 `buildUploadLocatorExpression` 与 CDP 调用序列（假页面记录 `DOM.setFileInputFiles` 的绝对临时文件路径和 `input`/`change` 事件调度），但**没有向真实文件输入框传输文件内容**；上传文件仅是临时目录中的合成文本文件，提交时只回传文件路径基名与数量。
- 回环服务器只监听 `127.0.0.1:0` 临时端口；控件漂移回退与意图契约探针中的 L2 下游是进程内桩响应，不调用真实模型或外网。
- 脚本依赖 `zod`（经 `mcp/browser_task` 依赖解析）与仓库内真实模块；依赖缺失会 fail-closed 非 0 退出，不静默跳过场景。本地 `pnpm test` 中的 `okr-entry-latency-baseline` / `okr-sdk-install-sample` 端到端用例要求干净工作树（`commitInfo.dirty=false`）或 Node 安装目录旁可找到 `npm-cli.js`，不满足时属于环境相关失败。
- `mcp/shared/recipe-compiler.mjs` 的 `compileRecipeArtifactFromTraceEvents` 仍会把 `pointer_click` 裸坐标步骤编入候选配方，且对纯坐标 trace 返回 `quality.promotionEligible=true`。本基线如实记录编译结果（`traceCompiledRecipe.compilerStepOps` / `compilerPromotionEligible`），负向探针证明的是确定性回放门（`tryBrowserRecipeFastPath`）拒绝将其升格为 `browser_batch` 执行，而不是编译器会剥离裸坐标步骤。
- 本地 SQLite 状态库属于可信本机状态；证据完整性由 `--analyze` 校验与账本幂等约束承担，不防御可任意改写本机数据库文件的恶意本机进程。
- 意图契约（intent version / params / expected outcome）只验证 AAP 侧的承载与拒绝边界，未改动或联调 `personal-skills`。

## 场景

### `orderFormUploadSubmit`

回环服务器提供 `POST /api/order`（记录 `{name, files}` 订单）与 `GET /api/order/status?operationId=` 权威状态回查。DOM 表单包含 `#name`（placeholder `姓名`）、`#attachment`（`type=file`，`aria-label=附件`）与 `#submit` 按钮。

配方 `order-form-upload-submit` 步骤：`fill #name` → `upload #attachment`（`files: ['{{file}}']`）→ `click #submit` → `read #status contains 已下单`，并带 `url_prefix` 断言指向 `/confirm`。三态对账记录 `planned`（配方、步骤数、每个意图的预期副作用与 2 个意图参数 Alice/Bob）→ `dispatched`（每个意图的 `operationId`、派发数、账本、观测结果与阻断重放记录）→ `verified`（服务端回读的 2 个后端订单名与计数）。

执行序列：

1. 正常路径：`file` 渲染为临时目录合成文件的绝对路径，一次订单写入；账本 `applied`，`aap_resume status` 与后端 `GET /api/order/status` 一致；
2. 已应用重放：同参数再次调用返回 `OPERATION_ALREADY_APPLIED`，订单数与 `browser_batch` 派发数均不变；
3. 回执丢失：服务器模式切换为 `dropAfterApply`，写入 Bob 订单后销毁连接；账本进入 `unknown`，后端回查已 `applied`；
4. 未知写入自动重放：同参数再次调用在 Hub 账本闸门被 `RECONCILIATION_REQUIRED` 阻断，`autoReplayCount=0`（后端订单数不增、派发数不增）；
5. 篡改对账输入：`reconcile_confirm` 传入非法 `confirmedEffect` 返回 `INVALID_ARGS` 且账本仍为 `unknown`，对不存在 `operationId` 返回 `OPERATION_NOT_FOUND`；
6. 确认 `applied` 后再次同参数调用仍返回 `OPERATION_ALREADY_APPLIED`，副作用不再增加。

### `controlDriftReverify`

复用相同回环订单服务器与表单（无上传）。配方 `order-control-drift-reverify` 含 `fill #name`、`click #submit`、`read #status` 与 `url_prefix` 断言，同样记录 planned/dispatched/verified 三态对账（意图 Dave/Eve，Eve 漂移失败后复验成功并复用 `operationId`）。

1. 原 `#name` 仍存在但 placeholder 改为 `公司`，并插入同 placeholder `姓名` 的诱饵 `#name-decoy`；调用返回 `BATCH_TARGET_CHANGED`、`effect=not_dispatched`，订单数为 0、诱饵值保持空、账本为 `not_dispatched`，保留确定性 `operationId`；
2. 移除旧控件与诱饵，新增 `#name-new`（placeholder `姓名`）；同参数重试成功一次并复用同一 `operationId`，返回 `driftDetected: [{stepIndex: 1, op: 'fill', oldSelector: '#name', resolvedSelector: '#name-new'}]`，fill 回执含 `matchedBy=semantic` 与 `resolvedSelector=#name-new`；
3. 已应用重放被 `OPERATION_ALREADY_APPLIED` 阻断；
4. 两个可见同语义输入（`#name-new`、`#name-dup`）时返回 `BATCH_TARGET_AMBIGUOUS`、`effect=not_dispatched`，订单数不变。

### 固定 15×10 零模型回放矩阵 `fixedReplay`

`fixed-replay-15x10` 在同一离线夹具上执行 15 个写/读写配方（`w105-search-read`、`w105-press-enter-submit`、`w105-check-consent`、`w105-extract-rows`、`w105-extract-attr`、`w105-wait-lazy-text`、`w105-hover-scroll-read`、`w105-open-detail`、`w105-upload-submit`、`w105-fill-submit`、`w105-login-two-fields`、`w105-wait-text-read`、`w105-multi-read`、`w105-tab-panel`、`w105-fill-click-extract`）各 10 次，共 150 次尝试：

- `recipeCount=15`、`attemptsPerRecipe=10`、`attemptCount=150`、`passed=150`、`failed=0`、`l2FallbackCalls=0`、`modelRequests=0`；
- 每条尝试记录 `attempt` 序号、`operationId`、`elapsedMs`、步骤/账本/后端写入观测，校验尝试编号唯一且逐配方递增、每配方 10 次全部通过、后端订单总数精确等于 `backendOrders.expected=30` 且 `actual=30`，无副作用泄漏；
- `recipeVersions` 记录 15 个配方的执行版本号；
- `statistics` 记录 `p50Ms`/`p95Ms`/`maxMs`/`meanMs`，`perRecipe` 记录每配方的同样统计与 `p95EqualsMax`（每次 10 次样本的 P95 等于最大值）；`summary.fixedReplayP50Ms`/`fixedReplayP95Ms` 必须与 `fixedReplay.statistics` 一致；
- `timingScope` 明确标注为“离线进程内 `hub.callTool(browser_task)` 在假 DOM + 127.0.0.1 订单 API 上的耗时，不可与真实 Chrome 15×10 L0 数字直接比较”；validator 拒绝移除或改写该说明。

### 负向探针

`negativeProbes` 固定包含 `replay`、`coordinatePromotion`、`driftFallback`、`intentContract`、`tamper` 五类，缺一或出现未知键均失败。

- `replay`：汇总已应用重放、未知写入零重放、漂移后重放与多匹配拒绝的期望；任一失败即门禁失败。
- `coordinatePromotion`：`raw-coordinate-click`（`pointer_click`）、`raw-coordinate-tap`（无 selector 的 `tap`）与 `compileRecipeArtifactFromTraceEvents` 编译出的含 `pointer_click` + `read` 配方。`fallbackToL2:false` 返回 `RECIPE_UNSAFE_COORDINATE_STEP`、`effect=not_dispatched`、无 `operationId` 且零派发；`fallbackToL2:true` 仅允许 L2 回退一次并保持 `browser_batch` 零派发，同参数重放 `OPERATION_ALREADY_APPLIED`。`summary.coordinatePromotionBlocked` 仅在全部拒绝且 `browser_batch` 派发计数为 0 时为 `true`。
- `driftFallback`：用进程内 L2 模型桩（可重定位、拒绝、丢回执）驱动 3 个意图（`relocate`、`refuse`、`lostReceipt`）的漂移回退，记录 `stoppedWrite`、各意图模型桩调用/账本/观测及 `reconciliation` 三态（planned 3 意图；dispatched 4 次 `browser_batch` 派发、3 次 L2 调用、1 条 `unknown` 账本、1 条 `not_dispatched` 账本；verified 2 个后端订单 `Relocated-公司`）。丢回执写入保持 `unknown`，同参数重放被 `RECONCILIATION_REQUIRED` 阻断且不增加副作用；拒绝类写入不产生后端订单。
- `intentContract`：`id=intent-contract`、`schemaVersion=1`，按固定顺序列出 6 个边界 `compile`、`params`、`expectedOutcome`、`invalidate`、`sideEffect`、`version`（各自含 `intentField`、`aapCarrier`、`enforcedBy`）。覆盖：缺失/未知/非标量/非对象参数返回 `RECIPE_PARAM_*` 且零派发；陈旧期望结果返回 `RECIPE_ASSERTION_FAILED`，已应用写入保持 `applied` 且不重放、不回退 L2；3 次漂移失败触发熔断使配方 `disabled=true`（第 4 次 `RECIPE_DISABLED` 且无新增派发）；丢回执保持 `unknown` 并以 `RECONCILIATION_REQUIRED` 阻断重放，`reconcile_confirm applied` 后重放返回 `OPERATION_ALREADY_APPLIED`；账本效应序列精确为 `applied,not_dispatched,unknown`；报告执行版本 2。
- `tamper`：在内存中克隆基线证据并施加固定 22 类篡改（`delete_control_drift_scenario`、`delete_order_upload_scenario`、`unknown_auto_replay_nonzero`、`unknown_replay_side_effect_leak`、`unknown_replay_not_blocked`、`invalid_reconcile_accepted`、`applied_replay_not_rejected`、`drift_side_effect_leak`、`ambiguous_not_rejected`、`coordinate_promotion_not_blocked`、`coordinate_batch_dispatch_nonzero`、`coordinate_trace_fastpath_not_rejected`、`coordinate_l2_fallback_dispatched_batch`、`missing_negative_probes`、`missing_limitations`、`gate_not_ok`、`cleanup_residue`、`schema_version_bump`、`invalid_commit_sha`、`bad_generated_at`、`external_network_claim`、`model_request_claim`），每类都必须被 `validateBaselineDocument` 拒绝并产生不同 `firstFailure`（`distinctFirstFailureCount === cases.length`）；`--analyze` 精确校验 `cases` 数量与固定 id 集合，不接受占位记录。

## CLI 与门禁

```sh
node scripts/okr-business-replay-baseline.mjs --out <仓库外路径>/business-replay-baseline.json
node scripts/okr-business-replay-baseline.mjs --analyze <仓库外路径>/business-replay-baseline.json
node scripts/okr-business-replay-baseline.mjs --help
node --test tests/okr-business-replay-baseline.test.mjs mcp/browser_task/browser-recipe-drift-reentry.test.mjs
```

- `--out` 必填且必须解析到仓库外；仓库内路径、缺值、未知参数、`--analyze` 与 `--out` 同用均按 `UsageError` 返回退出码 2。
- 门禁失败（任一场景检查、负向探针或 `validateBaselineDocument` 校验失败）时脚本以退出码 1 结束，并且**不写**证据文件。
- `--analyze` 只读校验已有证据；文件不可读、非 JSON 或校验失败返回退出码 2，对篡改/样本缺失/畸形输入 fail-closed。
- `gate.ok=true` 且校验通过后才通过 `mkdir` + `writeFile` 写入证据 JSON（含 `schemaVersion: 2`、`taskId`、`generatedAt`、`base`、`commit`/`commitInfo`、`environment`、`scenarios`、`fixedReplay`、`negativeProbes`、`summary`、`cleanup`、`gate` 与 `limitations`）。
- 校验器拒绝 `schemaVersion` 非 2、时间戳/提交号非法、`fixedReplay` 缺失、尝试编号伪造/交换、非有限延迟、P50/P95 与 `summary` 不一致、`l2FallbackCalls`/`modelRequests` 非 0、`backendOrders` 不守恒、`timingScope` 缺失或被改写、以及跨字段矛盾（如派发数/订单数被改但仍 >0、数组绑定被移动、阻断重放记录被清空、未知账本被洗成 `not_dispatched`、探针 `firstFailure` 重复/占位等）。

## 关键校验不变量

- `base` 为 40 位小写十六进制，取 `git merge-base HEAD origin/main`（无结果时回退 `git rev-parse origin/main`），绑定证据运行时所基于的当前 `main`；`commit` 为 40 位小写十六进制且等于 `commitInfo.sha`，`commitInfo.base` 等于 `base`；`commitInfo.dirty` 如实记录运行工作树状态。
- 证据 `limitations` 如实披露基线脚本自身不执行全量 `pnpm test` / `test:mcp-unit`，并记录交付时在精确 head 上另行运行的 `pnpm run test:mcp-unit` 退出码与通过数（与交付回执、PR 正文一致）；本地 `pnpm run verify` 的环境相关既有失败与真实浏览器/桌面手工套件未运行单独列明。
- 回执丢失响应的 `lostReceipt.errorCode` 固定为 `null`（真实 `browser_batch` 传输中断分支不携带分类错误码），validator 明确要求该字段为 `null`，防止伪造错误码混入。
- `environment.syntheticOnly=true`、`externalNetworkRequests=0`、`modelRequests=0`、`realBrowserUsed=false`、`realChromeExtensionUsed=false`、`realModelUsed=false`、`loopbackOnly=true`、`loopbackServersClosed=true`、`realFileContentTransferred=false`。
- 两个场景的 `autoReplayCount` 与 `summary.autoReplayCount` 必须为 0；每个重放/未知写入的副作用计数与派发计数必须守恒；`driftFailure.orderCountAfter === orderCountBefore`；所有阻断重放记录必须与观测计数绑定。
- 五个负向探针的 `rejected` 必须全部为 `true`；`summary.coordinatePromotionBlocked=true`、`summary.reconciliationComplete=true`、`summary.fixedReplayPassed=true`、`summary.allNegativeProbesRejected=true`；`summary.fixedReplayAttemptCount=150`、`fixedReplayP50Ms`/`fixedReplayP95Ms` 与矩阵一致。
- `cleanup.ok=true`、`cleanup.absent=true`、`cleanup.residue=[]`、`cleanup.errors=[]`、`cleanup.loopbackServersClosed=true`、`cleanup.mockSessionFactoryCleared=true`；运行结束删除全部临时目录并复查不存在，关闭全部回环服务器并清除 mock session 全局。
- 回归测试与关键测试计数：`tests/okr-business-replay-baseline.test.mjs` 5 个测试覆盖 schema v2 校验、跨字段篡改（含重算派发增量、订单总数、阻断重放记录、数组绑定、尝试编号与 P95 规则）与 22 条篡改用例的 `firstFailure` 唯一性；`mcp/browser_task/browser-recipe-drift-reentry.test.mjs` 24 个测试覆盖配方快路径、漂移重定位、写账本幂等与可信 `statusUrl` 权威状态核对。
- 证据 `negativeProbes.tamper.cases` 固定为 22 条，数量、固定 id 集合（与脚本 `TAMPER_MUTATION_IDS` 一致）均精确校验且每条 `rejected=true`；缺失或畸形任何必需字段都会让 `validateBaselineDocument` 返回 `ok:false` 并附带失败清单。

## 证据与复验

仓库外权威证据由入口脚本 `--out` 生成（例如 bot home 的 `okr-evidence` 目录），不要把证据写入工作树；复验时先跑 `--analyze`，再按需重跑回归测试与静态门禁 `pnpm run build`、`pnpm run check`、`pnpm run check:docs`、`pnpm run check:harness`。证据哈希与真实退出码以交付回执和实际运行结果为准。
