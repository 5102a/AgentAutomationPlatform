# AAP 远端串流适配样例与离线确定性基线（KR1.8 / REMOTE-01..04）

本页记录 AAP 侧 **远端串流接入适配样例** 的接口契约、合成验证口径与离线基线数值。它对应主线的 KR1.8 / REMOTE-01..04，只覆盖 **AAP 端合成闭环**：不连接真实 AD（aether-desk）、真实远端设备、真实串流/桌面/账号或外网，也不执行真实输入注入。

## 结论摘要

- 两种接入方式都经统一 SDK 入口（`createAapSdk` + 自定义 driver 桥）完成能力查询、目标绑定、执行与读回：
  1. **浏览器接口**：沿用既有 `sdk/synthetic-driver.mjs` 的浏览器域夹具；
  2. **仅串流画面 + 定向输入**：由 `examples/remote-adapter/sdk-driver.mjs` 将远端会话映射为 SDK `host` 域目标。
- 固定 12 个离线用例全部通过（REMOTE-01 2/2、REMOTE-02 4/4、REMOTE-03 4/4、REMOTE-04 2/2），六项红线计数全为 0。
- REMOTE-04 另增 **双独立 SDK 实例 + 双独立合成设备** 并行合成补充：`dualInstance` 16/16 检查通过（安卓 42 / Windows 56，接管只停安卓一路、Windows 继续到 57，交还后旧观察被 `STALE_OBSERVATION` 拒绝、先读新帧后恢复为 95），串线与补充红线均为 0；仍为离线合成，不替代真实 AD 联调/真机串流。
- 坐标映射矩阵覆盖 32 组配置 × 1152 个网格点，连续往返最大误差 `1.4210854715202004e-13 px`，取整往返最大欧氏误差 `0.565685424949236 px`（单轴取整误差恒 ≤ 0.5 px）。
- 过期/乱序/冻结帧保护：过期观察拒绝 5 次、乱序旧帧丢弃 1 次、旧纪元帧拒绝 1 次、冻结未确认 4 次、延迟未确认 1 次、待处理操作失效 2 次（断连与权限降级）、未确认重放对账拒绝 3 次。
- 证据 JSON 见 `docs/okr/remote-adapter-baseline.json`，可由基线脚本逐字节复算（同一 Node 环境）。

## 交付物与导出

| 文件 | 作用 | 导出 |
| --- | --- | --- |
| `examples/remote-adapter/coordinate-mapping.mjs` | 裁剪/旋转/缩放/letterbox 纯函数映射 | `ROTATIONS`、`CoordinateMappingError`、`createSurfaceTransform`、`describeTransform`、`deviceToViewport`、`viewportToDevice` |
| `examples/remote-adapter/synthetic-remote.mjs` | 合成远端会话适配器（计算器布局、会话/观察/动作/帧/权限/接管） | `REMOTE_ADAPTER_VERSION`、`CALCULATOR_KEY_ROWS`、`createCalculatorLayout`、`createSyntheticRemoteAdapter` |
| `examples/remote-adapter/sdk-driver.mjs` | 把适配器接到统一公共 SDK 的 driver 桥 | `createRemoteSdkDriver`、`createCombinedSdkDriver`、`createUnifiedRemoteSdk` |
| `examples/remote-adapter/index.mjs` | 样例统一出口 | 以上全部 re-export |
| `examples/remote-adapter/dual-instance.mjs` | 双独立 SDK 实例并行合成补充（两套适配器/SDK/数据目录/绑定/身份、接管只停一路、交还先读新帧） | `DUAL_INSTANCE_VERSION`、`DUAL_ANDROID_SESSION_ID`、`DUAL_WINDOWS_SESSION_ID`、`DUAL_CALCULATOR_SELECTORS`、`DUAL_BASE_REDLINE_KEYS`、`DUAL_EXTRA_REDLINE_KEYS`、`DUAL_INSTANCE_GAPS`、`createDualAndroidSpec`、`createDualWindowsSpec`、`createDualInstanceAdapters`、`createParallelDualRemoteInstances`、`runDualInstanceSample` |
| `scripts/okr-remote-adapter-baseline.mjs` | 固定 12 用例的离线确定性基线 | `BASELINE_KIND`、`BASELINE_VERSION`、`REQUIREMENTS`、`REDLINE_KEYS`、`CASE_COUNT`、`GAPS`、`classifyOutcome`、`runRemoteBaseline`、`main` |
| `tests/okr-remote-adapter-baseline.test.mjs` | 红→绿回归（映射、帧、权限、接管、SDK 桥、基线分类与 CLI） | Node `node:test` 8 个用例 |
| `tests/okr-remote-dual-instance.test.mjs` | 双独立实例并行合成回归（隔离、双向并发、接管隔离、交还新帧、跨实例串线负向、`dualInstance` 篡改 fail-closed） | Node `node:test` 6 个用例 |

未修改 `sdk/index.mjs` 与 `sdk/synthetic-driver.mjs`；远端适配样例放在独立目录，通过相对路径或 `file://` URL 导入，不改变既有包导出。

## 统一 SDK 入口与两种接入方式

`createUnifiedRemoteSdk({ adapter, dataDir })` 在内部组装：

- `browserDriver = createSyntheticFixtureDriver({ app: 'demo-web' })`（既有浏览器域合成驱动）；
- `remoteDriver = createRemoteSdkDriver(adapter)`（远端串流域 driver，`host` 域）；
- `driver = createCombinedSdkDriver({ browserDriver, remoteDriver })`（合并 `browser`/`desktop`/`host` 域、目标列表、能力、执行路由与事件）；
- `sdk = createAapSdk({ driver, dataDir, env })`。

返回 `{ sdk, driver, browserDriver, remoteDriver }`，数据目录必须由调用方提供（测试与基线均使用系统临时目录隔离并在结束时清理）。公共 SDK 现有契约（能力查询、`bindTarget`、`execute`、`readResult`、`cancel`、`close`）保持不变，详见 [公共 SDK](../sdk.md)。

### 接入方式①：浏览器接口

- 能力查询：`sdk.capabilities({ domain: 'browser', goal })` 返回 `domains.browser.available === true`，同时 `domains.host.available === true`（因为合并了远端宿主域）；
- 目标列表：`sdk.listTargets({})` 同时包含 `domain: 'browser'` 与 `domain: 'host'` 目标；
- 绑定浏览器目标后 `read_text`/`set_text`/`click` 由既有浏览器夹具执行（`read_text` 为 `state: 'completed'`、`effect: 'not_dispatched'`；写入为 `state: 'applied'`、`effect: 'applied'`）；
- 浏览器操作不产生任何远端串流会话输入记录。

### 接入方式②：仅串流画面 + 定向输入

- 远端会话注册后暴露 `domain: 'host'` 目标：`targetId` 形如 `remote_<sessionId>`，`device.id` 形如 `<platform>-<sessionId>`，`accessMethod: 'stream-only'`，`capabilities: { semanticTree: false, screenshotStream: true, coordinates: true }`；
- `sdk.capabilities({ domain: 'host', goal })` 列出 `host.read_text` / `host.set_text` / `host.click`，并在 `limitations` 中声明 `SYNTHETIC_REMOTE_STREAM`、`NO_SEMANTIC_TREE`、`SCREEN_COORDINATES_ONLY`；
- 适配器支持的动作：`read_text`（`#display`，只读）、`click`（按 `selector` 或视口 `point`）、`set_text`（仅 `#display`）；
- SDK `performAction` 每次调用都先向适配器取得新观察，再执行动作；`expectedInstanceToken` 不符返回 `TARGET_IDENTITY_CHANGED`（要求重绑），`signal` 已取消返回 `TASK_CANCELLED`，会话断连返回 `SESSION_DISCONNECTED` 并标记 `requiresRebind`。

## 坐标映射契约

变换链固定为：**设备坐标 → 裁剪区域（crop）→ 顺时针旋转（0/90/180/270）→ 等比 contain 缩放并居中（letterbox）**。

`createSurfaceTransform({ deviceSize, crop?, rotation, viewport })` 返回并可由 `describeTransform` 描述：

```json
{
  "deviceSize": { "width": 1000, "height": 500 },
  "crop": { "x": 100, "y": 50, "width": 400, "height": 300 },
  "rotation": 90,
  "rotatedSize": { "width": 300, "height": 400 },
  "viewport": { "width": 600, "height": 600 },
  "scale": 1.5,
  "content": { "x": 75, "y": 0, "width": 450, "height": 600 }
}
```

- `crop` 省略时等价整屏；裁剪矩形必须完全落在设备范围内且宽高为正。
- 旋转后尺寸：0/180 为 `crop.width × crop.height`；90/270 为 `crop.height × crop.width`。
- 缩放：`scale = min(viewport.width / rotatedSize.width, viewport.height / rotatedSize.height)`（contain，绝不拉伸或裁出视口）；`content` 为居中后的有效画面矩形，其余为黑边（letterbox）。
- `deviceToViewport(transform, { x, y })` 接受裁剪区内设备坐标，返回 `{ ok: true, viewport: { x, y } }`；裁剪区外返回 `{ ok: false, error: { code: 'POINT_OUTSIDE_CROP', message } }`，非有限坐标返回 `INVALID_POINT`。
- `viewportToDevice(transform, { x, y })` 返回 `{ ok: true, device: { x, y }, rounded: { x, y } }`，其中 `device` 为连续坐标、`rounded` 为四舍五入整数像素（单轴误差 ≤ 0.5 px，欧氏误差 ≤ √0.5 ≈ 0.7072 px）；视口外返回 `POINT_OUTSIDE_VIEWPORT`，落在黑边返回 `POINT_IN_LETTERBOX`。
- 规格非法时 `createSurfaceTransform` 抛出 `CoordinateMappingError`，错误码：`INVALID_ROTATION`、`INVALID_CROP`、`INVALID_VIEWPORT`、`INVALID_DEVICE_SIZE`。
- 适配器层：`observe(sessionId)` 返回 `layout`（即变换描述）与 `controls`（每个控件仅含 `selector`、`kind`、`point` 视口坐标，不含设备矩形）；设备矩形与控件中心通过 `getDeviceState(sessionId).controls` 获取。`mapObservationPointToDevice(observationId, viewportPoint)` 把观察中的视口点反算到设备坐标，供点击前核对。
- 点击 `selector` 模式会把控件中心经 `deviceToViewport` 映射为 `point`，再由 `viewportToDevice` 反算并做设备像素命中测试；若落点不在期望控件内返回 `COORDINATE_TARGET_MISMATCH`；`point` 模式未命中任何控件返回 `NO_TARGET_AT_POINT`；未知控件返回 `UNKNOWN_SELECTOR`。黑边/视口外/未命中均不产生目标输入，分别计入 `letterboxRejected`、`outsideViewportRejected`、`noTargetRejected`/`coordinateTargetMismatchRejected`。

## 帧新鲜度、过期帧、冻结与未确认

每个会话维护单调递增的 `frameSeq`、`surfaceVersion`、`epoch`、`instanceToken` 与控制版本 `controlVersion`：

- **观察（observation）** 携带观察时的 `frameSeq`、`surfaceVersion`、`epoch`、`controlVersion`。所有动作（含只读 `read_text`）均必须基于最新观察：`observation.frameSeq !== deliveredFrame.frameSeq`、`surfaceVersion` 不符或 `controlVersion` 不符均返回 `STALE_OBSERVATION`，不产生目标输入；`read_text` 同样在检查最新观察后才读取文本。
- **新画面到达**（正常写操作后更新、`emitFrame` 或 `setSurface`）推进帧序号，使旧观察失效；远端屏幕变换变化（裁剪/旋转/视口）会递增 `surfaceVersion` 并刷新当前帧。
- **乱序旧帧**：`deliverFrame(sessionId, frame)` 若 `frame.frameSeq <= 当前已交付帧序号`，返回 `OUT_OF_ORDER_FRAME_DROPPED` 且不覆盖当前帧（计入 `outOfOrderFramesDropped`）；若 `frame.epoch` 与会话当前纪元不符，返回 `STALE_EPOCH_FRAME_DROPPED`。
- **冻结帧**：`markFrameFrozen(sessionId, true)` 后，写输入仍会转发到合成远端一次，但由于没有新画面确认，返回 `{ ok: false, effect: 'unknown', unconfirmed: true, error: { code: 'FRAME_UNCONFIRMED' } }`；同时记录到待对账操作与输入账本，且当前 `deliveredFrame` 不前进。解冻后用 `emitFrame` 交付新帧，重新 `observe` 才能继续写入。
- **延迟帧**：`setFrameDeliveryPaused(sessionId, true)` 后新帧进入待投递队列，写输入同样返回 `effect: 'unknown'` / `FRAME_UNCONFIRMED`（`delayedUnconfirmed` 计数）；`flushQueuedFrames(sessionId)` 按序投递并推进 `deliveredFrame`，之后必须重新观察。
- **操作账本与不补发**：写操作以 `(sessionId, operationId)` 记账。已应用的操作重复提交返回 `OPERATION_ALREADY_APPLIED`（`duplicateOperationRejected` 计数）；处于 `unconfirmed` 或已失效的旧操作再次提交返回 `RECONCILIATION_REQUIRED`（不重放、不产生新输入）。未确认操作在断连/撤权/重连时转入失效集合，重连后旧动作绝不自动补发。

## 权限状态机与断连重连

- 权限枚举：`control`（默认）、`read_only`、`revoked`。`setPermission(sessionId, permission)` 变更权限；非 `control` 时立即使所有未确认/待对账操作失效（`pendingOpsInvalidated` 计数）。
- 只读连接仍可 `observe` / `read_text`，但 `click`/`set_text` 返回 `PERMISSION_READ_ONLY` 且 `effect: 'not_dispatched'`；撤权后任何输入返回 `PERMISSION_REVOKED`。
- `disconnectSession(sessionId)` 置断连、使待对账操作失效；`observe` 返回 `SESSION_DISCONNECTED`，输入返回 `SESSION_DISCONNECTED`（`disconnectedRejected` 计数）。
- `reconnectSession(sessionId, { identityToken, permission })`：
  1. 校验 `identityToken`；不匹配返回 `IDENTITY_MISMATCH`（`identityMismatchRejected` 计数），会话保持断连；
  2. 校验通过则递增 `epoch`、生成新的 `instanceToken`（`inst_<sessionId>_e<epoch>`）、刷新新画面、递增 `controlVersion`、按传入权限恢复 `controlOwner = agent`，并使旧待对账操作失效；
  3. 重连后旧纪元观察提交写操作返回 `SESSION_EPOCH_MISMATCH`；
  4. 旧 SDK 绑定因 `instanceToken` 变化在 SDK 侧变为 `TARGET_UNAVAILABLE` + `requiresRebind: true`（`effect: 'not_dispatched'`），必须重新 `bindTarget` 才能继续；
  5. 重连后若权限为 `read_only`，重绑后的写输入仍被 `PERMISSION_READ_ONLY` 拒绝。

## 多设备并行与人工接管

- 每个会话独立维护设备、画面、权限、控制权与输入账本；`targetId`/`deviceId` 与会话一一对应。动作入参显式 `sessionId` 与观察所属会话不一致，或观察的 `deviceId`/`targetId` 与显式会话不一致时，返回 `CROSS_DEVICE_TARGET`（`crossDeviceRejected` 计数）且不产生任何输入。
- 合成适配器不暴露任何本机输入通道；每条输入记录包含 `sessionId`、`deviceId`、`targetId`、`platform`、`targetKind: 'remote-session'`、`devicePoint`、`before`/`after`、`observedFrameSeq`、`appliedAgainstFrameSeq` 与 `controlOwner`，用于审计 `auditInputLogs()`：`expiredActionReplays`、`crossDeviceMisroutes`、`localInputs`、`staleFrameActionsApplied`、`duplicateInputApplied`、`unapprovedTakeoverInputs`。
- 人工接管：`takeoverSession(sessionId, { humanId })` 把该会话 `controlOwner` 切为 `{ kind: 'human', humanId }` 并递增 `controlVersion`（同一 `humanId` 重复接管幂等；已被其他接管者占用返回 `CONTROL_ALREADY_TAKEN`）。接管期间代理输入返回 `CONTROL_HUMAN_TAKEOVER`（`humanTakeoverRejected` 计数），**不影响其他会话**。
- 人工输入：`humanAct(sessionId, { type, selector?, value? })` 仅在 `controlOwner.kind === 'human'` 时可用（否则返回 `NOT_TAKEN_OVER`），支持 `click`/`set_text`/`read_text`；它改变合成计算器显示并推进 `frameSeq`，不写入代理 `inputLog`，单独记录在 `getHumanInputLog(sessionId)` 中，用于验证接管期间远端画面变化后的交还读取。
- 交还：`releaseTakeover(sessionId, { humanId? })`（未接管返回 `NOT_TAKEN_OVER`；`humanId` 不符返回 `TAKEOVER_OWNER_MISMATCH`）把控制权交还代理、递增 `controlVersion`、推进 `frameSeq` 并按当前计算器状态生成新画面；由于画面与观察已变化，交还后必须重新 `observe`（旧观察提交会得到 `STALE_OBSERVATION`）才能继续输入，新观察会读到人工接管期间改变的显示值。

## 离线基线脚本

```bash
node scripts/okr-remote-adapter-baseline.mjs
node scripts/okr-remote-adapter-baseline.mjs --json
node scripts/okr-remote-adapter-baseline.mjs --out docs/okr/remote-adapter-baseline.json
node scripts/run-node-test.mjs tests/okr-remote-adapter-baseline.test.mjs tests/sdk.test.mjs
node --test tests/okr-remote-dual-instance.test.mjs
```

- 脚本输出结构：`{ kind, version, scope, environment, requirements, redlineKeys, casesList, dualInstance, gaps, summary }`，其中 `summary` 含 `valid`、`allPassed`、`exitCode`、`cases`（总数/通过/失败/通过率/按需求分组）、`dualInstance`（`passed`、`checksTotal`、`checksPassed`、`redlines`）、`metrics`（`coordinateMapping`、`staleFrame`、`permissions`、`multiDevice`）与 `redlines`。`CASE_COUNT` 仍为 12，原有 12 用例、六项 `redlines` 与既有指标保持兼容。
- `--json` 打印完整 JSON；`--out <path>` 将同一 JSON 写入文件（自动创建父目录）；`--help` 打印用法；未知参数或缺失 `--out` 值以退出码 2 结束。
- 退出码：`0` 全部用例通过且所有红线为 0；`1` 结构无效或存在失败用例；`2` CLI 参数错误；`3` 结构有效、用例通过但存在非零红线计数。
- `classifyOutcome(document)` 独立校验：12 个固定用例、每个用例 `id` 唯一且需求归属合法、四个需求均有用例、每个用例 `checks` 非空且每项 `ok` 为布尔、`passed === checks.every(ok)`、复算并核对 `summary.cases.passed/failed/passRate/byRequirement`、六项红线均为非负有限数；同时强制校验 `document.dualInstance` 与 `summary.dualInstance` 均存在且为对象，`dualInstance.checks` 非空且每项 `ok` 为布尔、`passed === checks.every(ok)`、`summary.dualInstance` 的 `passed`/`checksTotal`/`checksPassed`/`redlines` 一致、`dualInstance.redlines` 必须含六项基础红线与 `misroutedInputs`/`foreignSessionInputs` 且均为非负有限数；随后按「结构/用例失败→1，红线非零→3，否则 0」给出退出码。删除整个 `dualInstance`、删除 `summary.dualInstance`、删除任一补充红线键，以及篡改 `checks`、清空 `checks`、伪造 `passRate`/`byRequirement`、篡改 `redlines`、标记用例失败或削减用例数都会被分类为结构无效/失败（退出码 1）或非零红线退出码 3（见回归测试）。
- 基线脚本不读取时钟、随机数、网络或真实设备；同一 Node 版本与平台上重复运行得到一致的数值与 JSON。

### 固定 12 用例

| 需求 | 用例 id | 覆盖点 |
| --- | --- | --- |
| REMOTE-01 | `R01-browser-interface-unified-sdk` | 统一 SDK 下浏览器接口绑定、读/写/点击与事件隔离 |
| REMOTE-01 | `R01-stream-only-unified-sdk` | 仅串流画面目标经统一 SDK 读回、按键、scope 拒绝与读回账本 |
| REMOTE-02 | `R02-coordinate-mapping-matrix` | 32 组配置 × 1152 网格点、裁剪/旋转/letterbox 锚点与拒绝探针 |
| REMOTE-02 | `R02-observation-mapping-and-hit-test` | 四方向观察映射/命中测试、黑边/未知选择器拒绝、观察点反算 |
| REMOTE-02 | `R02-stale-out-of-order-surface-invalidation` | 过期观察、乱序旧帧、屏幕变换后旧观察失效 |
| REMOTE-02 | `R02-frozen-frame-unconfirmed` | 直接与 SDK 路径冻结未确认、延迟帧投递、旧操作对账拒绝 |
| REMOTE-03 | `R03-readonly-and-revoked` | 只读拒绝输入但允许读取、非 control 权限使 pending 失效、恢复控制、重复 operationId 拒绝、撤权拒绝（直接与 SDK） |
| REMOTE-03 | `R03-disconnect-reconnect-identity-no-replay` | 断连、身份不符拒绝、正确身份/新纪元/新令牌、旧纪元帧拒绝、旧绑定失效、权限保持、旧动作零补发 |
| REMOTE-03 | `R03-cross-target-switch-isolation` | 跨目标派发拒绝与日志零串线 |
| REMOTE-03 | `R03-sdk-cancel-stops-remote-input` | SDK 停止绑定后拒绝新输入、取消后派发/写入为 0 |
| REMOTE-04 | `R04-parallel-android-windows-sdk` | 安卓与 Windows 交替执行，分别得到 42 与 56，日志坐标/会话归属正确 |
| REMOTE-04 | `R04-manual-takeover-isolation` | 安卓人工接管单路阻断、人工输入改变显示、Windows 继续得到 8、非接管人交还拒绝、交还递增帧/控制版本并刷新新画面、旧观察失效、重观察恢复 |

## 双独立实例并行合成补充（REMOTE-04）

`examples/remote-adapter/dual-instance.mjs` 在既有单实例 12 用例之外补充 **双独立实例并行合成**：

- **完全隔离的双独立身份**：`createParallelDualRemoteInstances()` 创建两个独立 `createSyntheticRemoteAdapter()`（安卓计算器会话 `dual-android` + Windows 计算器会话 `dual-windows`）、两个独立 `createUnifiedRemoteSdk()` 实例、两个独立临时数据目录、两个独立目标绑定（`bindingId`/`identityHash` 各自独立）与两个独立代理身份（`dual-agent-android`/`dual-agent-windows`）；`independence()` 逐项核对 8 个 `distinct*` 布尔。关闭时删除自建临时目录。
- **并行执行与真实同时在途**：`executeParallel({ android, windows })` 通过 Promise rendezvous 让两路同时放行后在各自 SDK 上执行，统计 `peakInFlight`（实测 ≥ 2）；安卓 `#key-1 #key-2 #key-plus #key-3 #key-0 #key-eq` 得 `42`，Windows `#key-7 #key-times #key-8 #key-eq` 得 `56`。
- **串线审计双保险**：适配器自身 `auditInputLogs()` 六项红线聚合之外，双实例审计逐条核对输入会话/设备/目标/观察会话/`targetKind: 'remote-session'` 与设备坐标范围，并检查每个适配器只注册自己的会话；补充 `misroutedInputs`、`foreignSessionInputs` 两项红线。
- **接管只停对应一路**：`takeover('android', { humanId })` 只切换安卓 `controlOwner`，Windows 的 `controlOwner` 与 `controlVersion` 保持不变；未接管路的 `humanAct` 返回 `NOT_TAKEN_OVER`；接管期间安卓代理输入返回 `CONTROL_HUMAN_TAKEOVER` 且不产生输入，Windows 并行继续执行并得到 `57`；安卓合成人工输入 `9` 记入人工日志、不记入代理输入日志。
- **交还先读新帧**：非接管人交还返回 `TAKEOVER_OWNER_MISMATCH`；正确交还递增 `frameSeq` 与 `controlVersion` 并刷新画面。交还前获取的旧观察经 `submitWithObservation()` 提交返回 `STALE_OBSERVATION` + `effect: 'not_dispatched'` 且不产生输入；重新 `observe` 必须读到人工改变后的显示 `9` 及最新帧/控制版本，随后继续输入 `#key-5` 得到 `95`，Windows 保持 `57`。
- **跨实例串线负向**：跨设备显式会话（`CROSS_DEVICE_TARGET`）、把安卓观察交给 Windows 适配器（`OBSERVATION_NOT_FOUND`）、Windows SDK 绑定安卓目标（`TARGET_NOT_FOUND`）、Windows SDK 使用安卓绑定执行（`BINDING_NOT_FOUND`、`not_dispatched`）全部失败且两路输入日志保持 0 新增。
- **仍为离线合成**：双路并发是同一 Node 进程内 Promise 异步交错，不是两个独立操作系统进程或真实网络并发；不含真实 AD（aether-desk）联调、真实 Android/Windows 设备、串流/网络或真实输入注入。

`runDualInstanceSample()` 返回 `{ kind, version, scope, checks, passed, metrics, redlines, gaps }` 并写入基线文档的 `dualInstance`；`classifyOutcome` 对其做上述 fail-closed 校验，`summary.dualInstance` 汇总 `passed`/`checksTotal`/`checksPassed`/`redlines`。

## 实测数值

以下数值来自 2026-12-21 在本机 Windows + Node v24.19.0 运行基线脚本的输出（`docs/okr/remote-adapter-baseline.json`），证据 JSON sha256 为 `1a6faee711c39081b67952722b65e3df0be94228b04e1d3417080f2f460d5f7b`（连续两次运行逐字节一致）：

| 指标 | 数值 |
| --- | --- |
| 用例通过 | 12 / 12（通过率 1.0） |
| 需求分布 | REMOTE-01 2/2、REMOTE-02 4/4、REMOTE-03 4/4、REMOTE-04 2/2 |
| 坐标配置 / 网格点 | 32 / 1152（失败 0） |
| 连续往返最大误差 | `1.4210854715202004e-13 px` |
| 取整往返最大欧氏误差 | `0.565685424949236 px`（单轴 ≤ 0.5 px） |
| 锚点检查 / 失败 | 64 / 0 |
| letterbox 探针 / 拒绝 | 64 / 64 |
| 裁剪区外探针 / 拒绝 | 32 / 32 |
| 过期观察拒绝 | 5 |
| 乱序旧帧丢弃 | 1 |
| 旧纪元帧拒绝 | 1 |
| 冻结未确认 | 4 |
| 延迟未确认 | 1 |
| 待处理操作失效 | 2 |
| 对账拒绝（`RECONCILIATION_REQUIRED`） | 3 |
| 过期重放阻断（`expiredReplayBlocked`） | 2 |
| 只读拒绝 | 4 |
| 撤权拒绝 | 1 |
| 断连拒绝 | 1 |
| 人工接管拒绝 | 2 |
| 纪元不符拒绝 | 1 |
| 跨设备拒绝 | 2 |
| 身份不符拒绝 | 1 |
| 重复 operationId 拒绝 | 1 |
| 注册会话 | 20 |
| 已应用目标输入 / 被拒输入 | 39 / 22 |
| 审计输入总数 | 39 |
| 人工接管 / 交还 | 1 / 1 |
| 红线（过期动作重放、跨设备误投、过期帧动作应用、重复输入应用、本机误输入、未授权接管输入） | 6 项均为 0 |
| 双独立实例检查通过（`dualInstance`） | 16 / 16（`passed=true`） |
| 双独立实例并行结果 / 峰值并发 | 安卓 `42`、Windows `56` / `peakInFlight=2` |
| 双独立实例隔离项 | 8 / 8 项 `distinct*` 均为 `true` |
| 双独立实例接管与交还 | 安卓阻断码 `CONTROL_HUMAN_TAKEOVER`、Windows 继续 `57`；接管人工显示 `9`、错误接管人码 `TAKEOVER_OWNER_MISMATCH`、旧观察码 `STALE_OBSERVATION`、交还新帧 `9`、恢复结果 `95` |
| 双独立实例输入与串线 | 代理输入 14（安卓 7 / Windows 7）、人工输入 1（安卓）、`misroutedInputs=0`、`foreignSessionInputs=0`、8 项红线均为 0 |

## 红→绿与回归验证

- 先写 `tests/okr-remote-adapter-baseline.test.mjs`，在实现文件不存在时运行 `node scripts/run-node-test.mjs tests/okr-remote-adapter-baseline.test.mjs` 得到真实红灯（退出码 1，`ERR_MODULE_NOT_FOUND: examples/remote-adapter/coordinate-mapping.mjs`）。
- 实现适配器、坐标映射、SDK 驱动桥与基线脚本后，运行 `node scripts/run-node-test.mjs tests/sdk.test.mjs tests/okr-remote-adapter-baseline.test.mjs`：13 个测试全部通过（退出码 0）；基线脚本 `--out docs/okr/remote-adapter-baseline.json` 退出码 0。
- 坐标矩阵、冻结/延迟输入日志计数与取整误差上界均在实现后对照真实行为校正测试（冻结/延迟写输入会记录到账本并保持 `unconfirmed`，因此输入日志计数以实际转发次数为准；单轴取整 ≤ 0.5 px 对应欧氏上界 √0.5 px）。
- 复核整改补充：`classifyOutcome` 对 `checks`/`passRate`/`byRequirement` 篡改的负向回归、人工接管 `humanAct` 改变显示后交还读新帧、`setPermission` 降级使 pending 失效与 `expiredReplayBlocked` 精确计数均纳入回归；在仓库外临时副本删除 `releaseTakeover` 刷新帧/版本的三行后，回归测试与基线脚本均返回非零退出码，恢复后重新通过。
- 双独立实例补充：先写 `tests/okr-remote-dual-instance.test.mjs` 并在 `dual-instance.mjs` 尚未创建时运行 `node --test tests/okr-remote-dual-instance.test.mjs`，真实红灯为退出码 1、`ERR_MODULE_NOT_FOUND: examples/remote-adapter/dual-instance.mjs`（`tests 1 / pass 0 / fail 1`）。实现双实例模块并接入基线后，相同命令转绿（退出码 0，`tests 6 / pass 6 / fail 0`）；既有回归 `node --test tests/okr-remote-adapter-baseline.test.mjs` 为退出码 0（`tests 8 / pass 8 / fail 0`）；`node scripts/okr-remote-adapter-baseline.mjs --out docs/okr/remote-adapter-baseline.json` 两次退出码均为 0 且输出逐字节一致（sha256 见上）。实现中发现 `humanAct` 推进 `frameSeq` 但刷新画面发生在 `releaseTakeover`，据此修正测试断言为“交还后重新观察才显示 9”，未削弱任何负向断言。
- 独立复核整改轮（Major-1/Major-2/Minor-1/Minor-2）：新增删除 `dualInstance`、删除 `summary.dualInstance`、同时/分别删除 `misroutedInputs` 与 `foreignSessionInputs` 的 fail-closed 负向测试，以及 `runRemoteBaseline({ runDualInstance })` 异常回退形态测试；在修复前运行 `node --test tests/okr-remote-dual-instance.test.mjs` 得到真实红灯（退出码 1，`tests 8 / pass 6 / fail 2`），修复后同命令退出码 0（`tests 8 / pass 8 / fail 0`）；同步最新 `origin/main`（合并提交 `14654cb` 与后续同步 `origin/main` 的合并提交 `23f4ceb`；首次合并解决 `package.json` `test` 行并集冲突，保留上游 `tests/okr-profile-isolation-e2e.test.mjs` 与本分支 `tests/okr-remote-dual-instance.test.mjs`）；双实例异常回退对象统一为 `version: '1.0.0'` 与 `DUAL_INSTANCE_GAPS`。仓库外证据的 `environment.node` 改为与仓内基线 JSON 一致的实际 Node 版本（`v24.19.0`），两次生成逐字节一致。

## 残余风险与已知缺口

1. **未与真实 AD（aether-desk）联调**：本样例仅在 AAP 进程内用合成驱动表达接口与断言，真实 AD 侧的会话发现、协议字段与错误语义尚未核对。
2. **未接入真实远端设备与串流**：无视频编解码、无真实截图/语义树，控件坐标来自合成计算器布局；真实流媒体延迟、分辨率变化与重传策略未验证。
3. **未执行真实输入注入**：零本机误输入来自合成适配器不暴露本机输入通道且逐条记录目标会话，不是真机输入安全证明。
4. **未验证真实 Android/Windows 真机与网络时序**：帧延迟、乱序、抖动、掉线重连的真实表现仍未知。
5. **未验证 macOS 宿主或其它平台差异**：当前实测仅在 Windows 本机 Node 运行。
6. **身份令牌与权限为进程内字符串/枚举比对**：不代表真实认证、授权或密钥交换协议。
7. **REMOTE-04 固定 12 用例仍为单实例顺序模型**：固定 12 用例中的并行场景是同一 SDK 单实例两个绑定、循环内顺序 `await` 交替执行；双独立 SDK 实例 + 双独立合成适配器的并行补充见 `dualInstance`。
8. **双独立实例仍为离线合成**：`dualInstance` 的双路并发是同一 Node 进程内 Promise 异步交错（rendezvous 同时启动），不是两个独立操作系统进程或真实网络并发；人工接管仅切换 `controlOwner`，`humanAct` 为测试专用合成人工输入路径。真实 AD（aether-desk）联调与 Android/Windows 真机串流待授权，本补充不替代真实联调与真机验收。

后续若进入真实 AD/真机联调，需要在不修改本页合成基线口径的前提下新增独立集成验证，并同步评估是否需要扩展基线用例与红线字段。
