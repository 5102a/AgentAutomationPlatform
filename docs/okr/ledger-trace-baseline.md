# KR3.2 副作用账本、安全门禁与 Trace 回放离线验收基线

本文记录 KR3.2 的 Q1 离线统一验收套件、覆盖基线、实测结果、防逃逸规则与残余风险。所有结论均来自仓库现行源码和本次真实离线运行，不依赖网络、浏览器登录态、桌面 Helper 或付费模型。

## 一、只读盘点结论

### 1. 状态底座与副作用账本

- [mcp/shared/state-kernel.mjs](../../mcp/shared/state-kernel.mjs) 使用单文件 `node:sqlite` WAL，固定 5 张表：`operations`（副作用账本）、`approvals`、`recipes`、`policy_rules`、`kv_meta`，受 `check-harness` 的 `<=5` 表红线约束。
- 账本以 `operation_id` 为主键，记录 `domain`、`target`、`binding_hash`、`state`、`effect`、`trace_id`、`late_replies_json` 与时间戳；支持操作预留、绑定哈希、幂等防重复、陈旧操作清理和 `reserveDesktopOperation` 桌面操作预留。
- 审批模型为持久化 HITL 票据：`approvals` 存 `snapshot_hash`、`grant_scope_json`、`status`、`decision`、`expires_at`；批准票据一次性消费，篡改、过期与重放会被拒绝。
- 策略拒绝落在 `policy_rules` 与 gate 层，覆盖内置支付/发送/删除等高危门禁、自定义 `deny`、正则校验、`POLICY_DENIED` 与审批模式联动。

### 2. 崩溃恢复与跨进程租约

- [mcp/shared/state-kernel.mjs](../../mcp/shared/state-kernel.mjs) 处理损坏库隔离、`SQLITE_BUSY` 不误隔离、`SCHEMA_TOO_NEW` pre-DDL 检查与历史 schema 无损升级（`approvals.grant_scope_json` 等列迁移及备份）。
- [mcp/shared/cross-process-lease.mjs](../../mcp/shared/cross-process-lease.mjs) 提供 OS 文件租约互斥、死 PID 锁自动回收、续约占锁、TOCTOU 防护与空锁宽限期。
- [mcp/shared/atomic-fs.mjs](../../mcp/shared/atomic-fs.mjs) 与 [mcp/shared/artifact-gc.mjs](../../mcp/shared/artifact-gc.mjs) 支撑原子写、双版本信封、滚动 GC 与崩溃后清理。

### 3. Trace 脱敏、索引与分析回放

- [mcp/shared/trace-engine.mjs](../../mcp/shared/trace-engine.mjs) 提供 `sanitizeUrlForTrace`、`sanitizeTraceText`、`sanitizeTraceArgs`，递归清除 URL Query、Bearer/Basic/JWT、API Key、邮箱、手机号与敏感键值。
- [mcp/shared/trace-index.mjs](../../mcp/shared/trace-index.mjs) 提供 JSONL 追加、有限字节/条数索引扫描与尾读，与引擎配合完成跨工具统一轨迹和诊断。
- [mcp/shared/trace-suggestion.mjs](../../mcp/shared/trace-suggestion.mjs) 与 Trace 引擎测试覆盖本地建议生成、证据不足回退、单次批准调用、拒绝重复/孤儿事件及不转发原始轨迹数据；CLI 的 `trace analyze/suggest` 与空报告路径也有既有测试。
- [mcp/browser_task/benchmarks/trace-to-eval.mjs](../../mcp/browser_task/benchmarks/trace-to-eval.mjs) 为纯 `node:*`/相对导入的离线工具：解析 JSONL、归类失败原型、脱敏真实域名/Query/邮箱/Token/手机号，并生成脱敏回放任务草案与最小 HTML 固件。

### 4. 盘点时发现的覆盖缺口与补齐

原有测试已覆盖 `state-kernel` 账本/审批/策略/损坏恢复、`cross-process-lease`、`trace-engine` 脱敏与建议回放、CLI Trace 输出和 Computer Use 桌面预留；但 `trace-to-eval` 的脱敏与分类/固件生成原本没有独立离线测试，且缺少把六个验收维度统一运行、统计分母与清理残留的入口。本次新增最小离线测试 [tests/okr-ledger-trace-baseline.test.mjs](../../tests/okr-ledger-trace-baseline.test.mjs)（2 个测试）和统一脚本 [scripts/okr-ledger-trace-baseline.mjs](../../scripts/okr-ledger-trace-baseline.mjs)，未改既有生产逻辑。

## 二、验收维度与覆盖证据

统一脚本固定 6 个验收维度，逐项在独立子进程中真实运行既有测试/套件：

| 维度 | 测试数 | 通过的测试来源与过滤模式 |
| --- | ---: | --- |
| `ledger` 账本 | 2 | `mcp/shared/exoskeleton.test.mjs` 的 `state-kernel enforces`；`mcp/computer_use/test/safety-guard-and-trace.test.mjs` 的 `reserveDesktopOperation` |
| `approval` 审批 | 2 | `mcp/shared/exoskeleton.test.mjs` 的 `aap hub exposes compact` 与 `Top-10 #1/#5/#8/#10` |
| `policyDenial` 策略拒绝 | 2 | `mcp/shared/exoskeleton.test.mjs` 的 `built-in gates` 与 `state-kernel P0/P1` |
| `crashRecovery` 崩溃恢复 | 4 | `state-kernel P0/P1`、`state-kernel historical schema`、`cross-process lease enforces`、`Corner-case audit Wave 1` |
| `traceRedaction` Trace 脱敏 | 3 | `mcp/shared/trace-engine.test.mjs` 的脱敏用例 2 个；`tests/okr-ledger-trace-baseline.test.mjs` 的 `trace-to-eval redacts` 1 个 |
| `traceReplayOrTraceToEval` Trace 回放或 trace-to-eval | 17 | `mcp/shared/trace-engine.test.mjs` 的 `trace suggestion` 11 个；`tests/trace-version-and-optimizations.test.ts` 的 `trace analyze|trace suggest|empty CLI trace report` 5 个；`tests/okr-ledger-trace-baseline.test.mjs` 的 `trace-to-eval classifies` 1 个 |

同一既有测试若支撑多个维度，会在各维度分别真实执行并计入该维度，不跨维度复制结果。JSON 报告为每次运行保留实际命令、参数、退出码、逐测试名称、覆盖说明与入口源码。

## 三、失败分母与防逃逸规则

- 每个维度必须 `tests > 0`；TAP 顶层摘要 `# tests/# pass/# fail/# cancelled/# skipped/# todo` 是权威分母。
- `failureDenominator = tests`；`skipped`、`todo`、`cancelled` 全部显式计入分母，任意一项大于 0 或明细中出现 `# SKIP`/`# TODO` 导致整体非零退出，不能通过跳过或待办逃避验收。
- 零测试、仅含合成文件测试节点、非零退出码、超时（默认每项 120 秒）、spawn 错误（如 `ENOENT`）均判失败。
- 清理后临时根目录或残留路径仍存在、清理抛错均判失败；整体退出码在全部维度通过且无残留时才为 0，否则为 1。

## 四、纯离线与隔离策略

- 脚本仅使用 `node:*` 与相对路径模块，不发起网络请求、不调用付费模型；报告固定记录 `offline: true`、`networkCalls: 0`、`paidModelCalls: 0`。
- 每次运行通过 `mkdtemp` 在系统临时目录创建独立 `aap-okr-ledger-trace-*` 根目录，设置隔离的 `TMP/TEMP/TMPDIR/AAP_DATA_DIR`，并删除可能继承的 `AAP_STATE_DB`、`AAP_BROWSER_TASK_CONFIG`、`AAP_COMPUTER_USE_CONFIG`，防止串到用户真实状态或产生跨用例串扰。
- 每个维度/测试独立子进程运行 TAP 并在完成后释放输出缓冲；运行结束在 `finally` 中递归删除临时根目录，并复核残留。

## 五、命令与当前实测

```bash
node scripts/okr-ledger-trace-baseline.mjs --self-test
node scripts/okr-ledger-trace-baseline.mjs
node scripts/okr-ledger-trace-baseline.mjs --json --out <仓库外证据文件路径>
pnpm run test:okr:ledger-trace
```

本次实测（Node v24.19.0，Windows）：

- `--self-test`：退出码 0，17/17 防逃逸与解析自检通过。
- 统一基线：退出码 0；6 个维度共 30 个测试，30 通过、0 失败、0 skipped、0 todo、0 cancelled，失败分母 30；各维度依次为 2/2/2/4/3/17，均 `exitCode 0`；临时目录 `removed: true`、`residueCount: 0`。
- `node --test --test-isolation=none --test-reporter=tap tests/okr-ledger-trace-baseline.test.mjs`：退出码 0，2/2 通过。
- `node scripts/check-node.mjs`、`node scripts/check-docs.mjs`、`node scripts/check-harness.mjs`：退出码均为 0。

`package.json` 已将新增离线测试登记进默认 `test` 脚本，并新增 `test:okr:ledger-trace` 直接运行统一验收基线。

## 六、残余风险与边界

- 当前工作区未安装根 `node_modules`（缺少 `typescript` 等开发依赖），本基线只纳入已确认可离线、无第三方依赖的精确测试子集；依赖第三方包的 TS/完整 MCP 套件需在依赖安装后另行执行。
- `mcp/shared/exoskeleton.test.mjs` 全量包含依赖 Helper 超时环境与第三方包（如 `zod`）的用例，本基线只运行其中已确认纯离线的子集，不把环境失败混入基线。
- 离线基线验证的是本地确定性逻辑、账本/门禁语义、恢复路径、脱敏与回放夹具生成，不等同于真实浏览器、桌面、模型或外部服务端到端验收；这些仍需各自在线/实机回归覆盖。
- 报告中的外部证据文件位于仓库外，由 `--out` 参数生成；仓库仅提交脚本、测试与本文档，不固化个人绝对路径或大体积运行产物。
