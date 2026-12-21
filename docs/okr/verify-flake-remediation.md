# L14 — `pnpm run verify` 3 项 timing-sensitive / 环境敏感测试 flake 修复

本文记录 KR3.4 稳态复测前置切片（item 34 / item 117 后续）的根因定位、确定性修复与红→绿证据。仅使用本机 loopback、合成子进程与测试夹具，未使用真实桌面、真实浏览器用户会话、账号、外网、真机或真实模型（HOST-SAFE-01）。

## 背景与证据来源

H1 的 30 次本地 `pnpm run verify`（提交 `9116033a5e`，证据目录 `local-verify-30-20261221.records/`）中记录：

- 22/30 次失败于 `mcp/shared/exoskeleton.test.mjs:868` 的 HelperClient 450ms 超时测试；
- 1 次（run 29）失败于 `mcp/browser_task/browser-recipe-drift-reentry.test.mjs:1246` form submit loopback fixture；
- 1 次（run 14）失败于 `mcp/browser_task/stagehand-native.test.mjs:106` paused Service Worker lane relay；
- run 1–2 失败于 fresh worktree 缺 `mcp/browser_task/node_modules`、`mcp/computer_use/node_modules`，属于依赖安装问题，不在本切片代码范围。

## 根因与修复

### 1. HelperClient 450ms 超时测试与 Node 子进程冷启动竞态（`mcp/shared/exoskeleton.test.mjs`）

`HelperClient.call` 在写入 stdin 后立刻启动超时计时。测试用 `process.execPath` 启动 Node 假 Helper，在 `pnpm run verify` 的 4 并发测试负载下，Node 冷启动加脚本加载可稳定超过 450ms，导致首次超时后的自动重试也在子进程就绪前再次超时（日志均显示 `list_windows timed out after 450ms`）。

修复：

- `mcp/computer_use/helper-client.mjs` 构造函数增加可选 `timers` 注入（`setTimeout` / `clearTimeout`），仅覆盖 RPC 超时路径；默认仍使用全局定时器，进程强杀兜底定时器保持真实定时器。产品超时、poison-and-restart 与只读重试一次/写操作 `effect=unknown` 语义不变。
- 原测试改为注入手动定时器：假 Helper 在收到请求后回写 `helper_request` 事件，测试确认请求已送达后再显式触发超时，因此不再依赖子进程调度耗时；仍断言超时时长 450ms、只读重试后 `run === 2`、写操作超时只报一次 `HELPER_TIMEOUT_AFTER_DISPATCH` 且不重启不重发（`run-count.txt` 保持 2）。
- 新增真实定时器回归测试：先用宽松预算预热子进程，再用默认 600ms 超时验证真实定时器路径会按预算拒绝写操作且不重试（`run-count.txt` 保持 1）。

### 2. 两个 loopback 夹具命中 Node fetch 的 WHATWG 禁止端口（`stagehand-native.test.mjs`、`browser-recipe-drift-reentry.test.mjs`）

Node 内置 undici 的 `requestBadPort` 会拒绝 82 个 WHATWG 禁止端口（即使目标是 `127.0.0.1`）。本机 Windows 动态端口范围为 1024–15000，其中包含 19 个禁止端口（如 6000、6666、6679、10080 等），`server.listen(0, '127.0.0.1')` 可能随机选中它们：

- `stagehand-native.test.mjs` 的 fake CDP server 被 `createIsolatedLaneRelay` 的 `fetch('/json/version')` 访问，命中时失败为 `TypeError: fetch failed` → `cause: Error: bad port`（与 run 14 日志一致）；
- `browser-recipe-drift-reentry.test.mjs` 的 form submit loopback server 被测试内 `fetch('/api/submit')` 访问，命中时失败为 `BATCH_PAGE_CONTEXT: ... (fetch failed)`（与 run 29 日志一致）。

修复：

- 新增测试夹具 `mcp/browser_task/test/loopback-port.mjs`，导出 `isFetchBlockedPort` 与 `listenLoopback(server, host)`：以 `listen(0)` 绑定后若端口在 undici 禁止端口集合内，则关闭并换新临时端口重试（最多 8 次，仍失败则报错）。
- `browser-recipe-drift-reentry.test.mjs` 的 `startLoopbackServer` 改用 `listenLoopback`（同时覆盖 form submit 与 list/modal confirm 两个 loopback 用例）。
- `stagehand-native.test.mjs` 的 fake CDP server 与 standby 夹具 server（后者被 `connectStagehandNative` 的 `fetch('/ready')` 访问）改用 `listenLoopback`。

## 红→绿实测（本机真实运行）

| 用例 | 修复前（红） | 修复后（绿） |
| --- | --- | --- |
| HelperClient 超时测试（隔离串行循环） | 12 次运行中 8 次失败（exit 1，`list_windows timed out after 450ms`） | 20 次运行 20 通过 / 0 失败；4 并发 × 5 次共 20 次运行 20 通过 / 0 失败 |
| HelperClient 真实定时器回归 | —（新增） | 随同上述每次运行通过 |
| `stagehand-native.test.mjs:106`（预加载 `net.Server.prototype.listen` 强制首个 `listen(0)` 落到 10080） | 1 次运行 1 失败（精确复现 `fetch failed ... bad port`） | 10 次运行 10 通过 / 0 失败 |
| `browser-recipe-drift-reentry.test.mjs:1246`（同上强制 10080） | 1 次运行 1 失败（精确复现 `BATCH_PAGE_CONTEXT ... (fetch failed)`） | 10 次运行 10 通过 / 0 失败 |

定向整文件复跑：`exoskeleton.test.mjs` 28/28，`browser-recipe-drift-reentry.test.mjs` 8/8，`stagehand-native.test.mjs` 13/13，均 rc=0。

## fresh worktree 依赖说明

fresh worktree 需具备根 `node_modules` 与 `mcp/browser_task/node_modules`、`mcp/computer_use/node_modules`（可用指向已有检出的 junction，二者均为 gitignored）。H1 run 1–2 的 `test:mcp-unit` import 失败即由此引起；本切片未修改依赖安装流程。

## 门禁（实测退出码）

工作树以 junction 复用主检出依赖（根 `node_modules`、`mcp/browser_task/node_modules`、`mcp/computer_use/node_modules`），默认 `pnpm run` 会触发依赖校验并因 junction 指向项目根外而拒绝安装；使用 `--config.verify-deps-before-run=false` 绕过该校验，等价命令也直接以 `node` 执行并得到相同结果。

- `pnpm --config.verify-deps-before-run=false run build` → rc=0（`tsc --build tsconfig.build.json` 直接运行 rc=0）
- `pnpm --config.verify-deps-before-run=false run check` → rc=0（`tsc -p tsconfig.json` 直接运行 rc=0）
- `pnpm --config.verify-deps-before-run=false run check:docs` → rc=0（校验 44 份 Markdown、442 个库内链接、90 处正文库内路径，0 违规）
- `pnpm --config.verify-deps-before-run=false run check:harness` → rc=0（测试归类 121 个、入口 4 个、库内链接 466 个、反过拟合生产源码 145 个文件）
- `node scripts/check-modules.mjs` → rc=0
- `node --test mcp/shared/exoskeleton.test.mjs` → 28/28 pass，rc=0
- `node --test mcp/browser_task/browser-recipe-drift-reentry.test.mjs` → 8/8 pass，rc=0
- `node --test mcp/browser_task/stagehand-native.test.mjs` → 13/13 pass，rc=0
- `node --test mcp/computer_use/test/safety-guard-and-trace.test.mjs` → 12/12 pass，rc=0
- `git diff --check` → rc=0

本切片未重跑 30 次完整 `pnpm run verify`（成本高且非本切片范围），以 3 个受影响测试文件的隔离循环/并发压力与定向红→绿探针替代。

## 残余风险

- 其余 MCP 测试中若存在直接 `listen(0)` 并被 `fetch` 访问的 loopback 夹具，仍有命中禁止端口的概率；本切片仅修复上述 3 个已观测用例及同文件 standby 夹具，未做全仓扫描。
- `createIsolatedLaneRelay` 自身 relay server 仍用 `listen(0)`；其 URL 目前仅作为 `extensionCdpUrl` 经 WebSocket（`ws` 实测可连接禁止端口 10080）传递，未观测到 `fetch` 访问，故未改产品代码。
- 真实定时器回归测试依赖预热后 600ms 预算内的定时器触发，在极端 CPU 饥饿下理论上有计时抖动风险，但不再依赖 Node 冷启动耗时。
