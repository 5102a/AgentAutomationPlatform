# 运行时资源与租约无泄漏离线基线（KR2.3 / L3）

本文记录 L3 切片「运行时资源与租约无泄漏离线验证」的口径、覆盖矩阵、fail-closed 规则与复验命令。基线脚本：`scripts/okr-runtime-leak-baseline.mjs`；回归：`tests/okr-runtime-leak-baseline.test.mjs`。

## 口径与边界

- **HOST-SAFE-01 合成离线**：全部场景只使用真实仓库模块 + 系统临时目录 + 临时目录内生成的合成脚本。不触碰真实进程树、真实桌面、真实浏览器标签、真实用户会话、真实数据目录、远端设备、外网或真实模型。
- 不替代 item 115 的正式 60m Hub 空闲性能基线；本切片只验证新入口路径（SDK / LIVE / REMOTE）及共享子进程、跨进程租约、临时目录、SQLite WAL 四类资源的清理无泄漏。
- LIVE 入口使用真实的纯内存状态机 `mcp/shared/live-control.mjs` 与合成时钟，不执行 `scripts/aap-live.mjs` 的真实语音/STT 子进程桥。
- 桌面子进程覆盖使用真实的 `mcp/computer_use/helper-client.mjs` 启动/取消/超时/关闭机制，但 helper 是临时目录中的合成 Node 脚本，不是真实 C#/macOS helper 二进制。
- 隔离环境通过 `AAP_DATA_DIR` 指向每个场景的临时目录，并清空 `AAP_STATE_DB`、`AAP_UPDATE_HOME`、`AAP_BROWSER_TASK_CONFIG`、`AAP_COMPUTER_USE_CONFIG`，避免污染用户真实数据目录。

## 四类资源与 OS 级信号

| 资源类 | JSON 键 | 判定依据 |
| --- | --- | --- |
| 子进程 | `childProcesses` | 场景内通过 `process.execPath` 启动的合成子进程在清理后 `isProcessAlive(pid)` 为 false；`residualProcesses` 采用有界稳定采样（每 25ms 采样、连续 2 次为 0 才判稳定、最多等待 2000ms）最终必须为 0，且 `residualProcessSettled=true`、`residualProcessSamples>=2` |
| 跨进程租约 | `leases` | 递归扫描临时根目录下 `*.lease.json`，正常释放/取消/超时/死 pid 回收后必须为 0 |
| 临时目录 | `tempDirs` | 每个场景临时目录删除后不存在；全局审计扫描临时根目录残留条目为 0 |
| SQLite WAL 句柄 | `walHandles` | `state-kernel` 关闭后临时根目录下不存在 `*-wal` / `*-shm`，且临时库目录可删除 |

泄漏计数全部来自真实 OS 信号（进程存活、文件系统残留、删除失败、`process.getActiveResourcesInfo()` 的 `ProcessWrap`/`ChildProcess`），不依赖模拟计数。

## 覆盖矩阵（13 个场景）

| 场景 id | entry | triggers | 验证点 |
| --- | --- | --- | --- |
| `sdk.cancel_inflight` | sdk | cancel | 取消在途 hold 写操作：返回 `TASK_CANCELLED` / `not_dispatched`，未写入，租约释放 |
| `sdk.close_inflight` | sdk | abnormal_exit | 在途操作期间 `close()` 中止并结算，WAL/租约/临时目录清理 |
| `sdk.lease_timeout` | sdk | timeout | 租约争用超时返回 `RESOURCE_LEASE_BUSY`，不残留额外锁 |
| `sdk.abnormal_exit_reclaim` | sdk | abnormal_exit | 子进程 `exit(7)` 留下死 pid 租约，SDK 回收后执行成功 |
| `live.cancel_pending` | live | cancel | 取消后挂起步骤终止、重复取消幂等、取消为终态、停止后零派发 |
| `remote.disconnect_revoke_cleanup` | remote | disconnect, cancel | 只读/撤销拒绝写操作、断开返回 `SESSION_DISCONNECTED`、binding cancel 后资源清零 |
| `helper.normal_close` | shared | normal | `HelperClient.close()` 终止合成 helper 子进程 |
| `helper.abort_blocking_call` | shared | cancel | 阻塞 RPC 被 abort 后返回 `ABORTED`，毒化重启并终止子进程 |
| `helper.timeout_action` | shared | timeout | 写动作超时返回 `HELPER_TIMEOUT_AFTER_DISPATCH`，effect 为 `unknown`，子进程终止 |
| `helper.abnormal_exit` | shared | abnormal_exit | 合成 helper 退出触发 `HELPER_EXITED`，子进程回收 |
| `lease.cancel_and_timeout` | shared | cancel, timeout | 跨进程租约等待支持 abort 与超时，不产生额外锁 |
| `tempdir.artifact_gc_prune` | shared | abnormal_exit | `artifact-gc` 清理合成孤儿子目录并保留非匹配目录 |
| `wal.direct_kernel_close` | shared | normal | `state-kernel` 关闭后 `-wal`/`-shm` 消失且临时库目录可删除 |

`summary.byEntry` 覆盖 `sdk`、`live`、`remote`、`shared`；`summary.byTrigger` 覆盖 `normal`、`abnormal_exit`、`cancel`、`disconnect`、`timeout`，其中 `abnormal_exit`、`cancel`、`disconnect`、`timeout` 为必需触发条件。

## Fail-closed 规则与退出码

- 任一场景 check 失败、`error` 非空、泄漏计数非 0、清理失败、`--inject-leak` 注入后门禁失败、提交为脏树、字段缺失或类型不符、`limitations` 未披露合成边界与 item 115 边界，均判定失败。
- 场景矩阵按 `SCENARIOS` 定义钉死：`scenarios[]` 的顺序与每个场景的 `id` 必须与 `SCENARIOS` 精确一致，且 `entry`、`triggers`（顺序与集合）与 `title` 必须与对应定义完全一致；缺失场景、多余/未知场景、重复场景、乱序/逆序排列或重标 `entry`/`triggers`/`title`（即使同步了 `summary` 聚合计数）都会被拒绝。
- **`--analyze` 边界**：`--analyze` 执行的是结构、字段类型、场景矩阵钉死与文档自洽校验，不等价于运行真实性证明，也不会验证 `checks` 标签是否由真实执行产生；通过 `--analyze` 只能说明文档符合本基线的证据契约，真实运行结论仍以干净树上重新执行基线脚本为准。
- 退出码：`0` 干净基线通过或 `--analyze` 校验通过；`1` 门禁/校验失败、注入泄漏探针、脏树或畸形证据；`2` CLI 参数错误（未知参数、`--out` 指向仓库内、`--out` 与 `--analyze` 互斥、`--analyze` 与 `--inject-leak` 互斥、非法 `--inject-leak` 类型）。
- `--inject-leak` 支持 `child`、`lease`、`tempdir`、`wal` 四类，故意真实留下一种泄漏：期望退出码 `1`、不写 `--out` 证据文件、stdout diagnostics JSON 中 `gate.ok=false` 且 `injectedLeaks[0].kind` 与对应 `leaks` 键大于 0；同时应急清理证明主机临时目录被删除、无残留子进程（`cleanup.ok=true`、`cleanup.tempRootAbsent=true`、`residualProcesses=0`）。
- 证据 JSON 的 `gate.ok` 为 true 时才写入 `--out`；`--out` 必须位于仓库外。

## 证据 JSON 字段

- 顶层：`schemaVersion`、`taskId`（`AAP-OKR-RUNTIME-LEAK-01`）、`title`、`generatedAt`、`commit`、`commitInfo`（`sha`/`branch`/`dirty`/`exitCode`/`error`）、`node`、`platform`、`arch`。
- `environment`：`syntheticOnly`、`hostSafe01`、`externalNetworkRequests=0`、`realProcessTreeTouched` 等真实资源标记全为 false、`realDataDirTouched=false`、`usesRealRepoModules=true`、`modules`、`tempRootPrefix`。
- 结果：`entries`、`resourceClasses`、`scenarios[]`（`id`/`entry`/`triggers`/`title`/`passed`/`error`/`checks[]`/`leaks`）、`summary`（`scenarios`/`passed`/`failed`/`byEntry`/`byTrigger`）。
- 泄漏账本：`leaks`（四类键 + `total`，必须全 0）、`globalLeaks`（全 0）、`leakDetails`（必须为空）、`cleanup`、`residualProcesses`、`residualProcessNames`、`residualProcessSettled`、`residualProcessWaitMs`、`residualProcessSamples`、`setupErrors`、`injectedLeaks`。
- 残留进程采样口径：`residualProcessSettled` 必须为 true，`residualProcessWaitMs` 为非负有限数，`residualProcessSamples` 必须为 `>=2` 的整数（对应连续 2 次零采样稳定判定）；超时仍残留或采样未稳定即判定失败。
- 契约与诚实边界：`definitions`、`gate`、`limitations`、`gaps`。

## 复验命令

```bash
node --test tests/okr-runtime-leak-baseline.test.mjs
node scripts/okr-runtime-leak-baseline.mjs --out <repository-outside-evidence.json>
node scripts/okr-runtime-leak-baseline.mjs --analyze <repository-outside-evidence.json>
node scripts/okr-runtime-leak-baseline.mjs --out <repository-outside-probe.json> --inject-leak child
```

`pnpm run okr:runtime-leak` 等价于运行基线脚本，需自行追加 `--out` 或 `--analyze`。

## 诚实边界与已知缺口

- 未覆盖真实 OS 级父进程强杀后的孤儿清理（Windows Job Object / 进程树语义）与真实 Computer Use helper 二进制生命周期。
- 未覆盖真实 Browser Use 扩展/Native Host 会话、真实远端 Android/Windows 串流设备，以及长时间 soak/泄漏增长趋势。
- 正式 item 115 的 60m Hub 空闲基线为独立交付物，不由本离线基线替代。
- 残余风险：`HelperClient` 诊断事件写入为 fire-and-forget，基线通过有界稳定采样等待子进程句柄释放，并以临时目录/WAL/租约/子进程零残留作为最终判定；若超时仍有句柄残留则如实判失败而非静默等待。
- `--analyze` 只做结构与自洽校验，不证明执行真实性；`checks` 标签或伪造场景内容若符合字段契约不会被当作真实运行证据，需以干净树重跑基线脚本复核。
