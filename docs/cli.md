# AAP CLI 命令行手册

[项目首页](../README.md) · [项目知识库](README.md) · [现行架构](architecture.md) · [操作手册](operations.md)

`aap` 是 AAP 外骨骼的**极简纯本机 CLI**（[src/cli/index.ts](../src/cli/index.ts)，零第三方依赖、无需启动任何后台服务）。全部命令支持 `--json` 输出结构化回执，面向终端用户与外部 AI Agent 统一复用。

## 全局选项与退出码

- 全局选项：`--json`（输出纯 JSON）、`-h` / `--help`（支持域级帮助 `aap <命令域> --help`）。
- 退出码：`0` 成功 · `2` 参数/用法错误 · `5` 网络请求失败（如 GitHub Releases 不可达）· `1` 其它执行失败。

## 1. `aap mcp` — 本机 MCP 目录与宿主接入

```text
aap mcp list [--json]
aap mcp config <aap|aap_browser_use|aap_computer_use>
aap mcp install aap --client <claude|claude-desktop|codex|cursor|windsurf|vscode|antigravity|pi|omp|all> [--json]
aap mcp install --all --client <Agent|all> [--json]
aap mcp serve <名称>
```

- `aap` 对应统一精简外骨骼入口 [mcp/hub.mjs](../mcp/hub.mjs)（10 核心工具 / `<5KB` Schema，浏览器统一暴露 L2 `browser_task` + `browser_headers`，保留桌面外骨骼与 `aap_recipe`/`aap_trace`/`aap_guide`/`aap_resume`，含 progress/cancel 透传与无状态 Elicitation，按需显式安装）。
- `--all` 安装标准双肢体 `aap_browser_use` 与 `aap_computer_use`。
- 通过 `aap_discover(topic="profiles")` 查看本机浏览器的 Profile。Firefox 和可读取的 Safari Profile 仅展示，标记为 `pairingSupported: false`。`discoveredProfiles` 列出尚未关联的目录，`providers` 列出配对与在线状态。首次连接多 Profile Native Host 时扩展自动注册，使用返回的 `explicitOnly` Provider 名称调用。新连接不会替代默认账号，取消授权后不会自动重绑。HTTP(S) 访问、跳转和下载不再按域名过滤，旧 `origins` 配置不参与选账号或授权。
- 配对浏览器操作默认在任务页显示虚拟光标，后台执行仍保持原有焦点。无需录屏。若要关闭，给 Hub 的 `browser_task` 传 `advanced.recordVideo: { enabled: false, showCursor: false }`。
- 扩展新建 Header Profile 时首个键默认为 `x-tt-env`。「导入 / 导出」支持粘贴或读取文本文件。导入自动识别 K-V、cURL、普通 JSON 对象、Profile JSON 和 `lanePresets`。单个配置可勾选后追加或新建，多套可合并或覆盖。导出默认 K-V，可切换 cURL 或 JSON 后复制或下载。只有 JSON 可保留名称、停用项及多套配置。
- Hub 使用 `browser_headers(op="import", name="demo", params={input: text})`。普通请求头按名称追加或新建，未指定名称时新建。多套配置省略 `name`，默认按 Profile 名合并，显式传 `params={input: text, strategy: "replace"}` 才覆盖全部。导出用 `browser_headers(op="export", name="demo", params={format: "kv"})`，返回 `text`。支持 `kv|curl|json`，默认仅当前 Profile，全部配置使用 `params={format: "json", scope: "all"}`。独立 MCP 将 `params` 内字段直接传给工具。旧版 JSON、cURL 操作继续支持，所有导出默认脱敏，包括 `export_curl`。导入时跳过敏感头的 `<REDACTED>` 占位符，同名配置保留原有敏感值。通过单个 Profile 或包含敏感头的请求头列表新建配置时，扩展保留当前选择。
- 所有注册默认经 [mcp/supervisor.mjs](../mcp/supervisor.mjs) 挂载，支持零断连热重载与坏版本自动回滚。
- macOS 桌面权限从实际使用的 MCP 客户端发起引导并回验。`node mcp/computer_use/setup-macos.mjs --install --wait` 会先安装 `~/Applications/AAP Desktop Helper.app`（预编译二进制优先，其次本机 Cargo 构建），再引导 TCC 权限；`aap mcp install` 与 `aap update` 自动执行同一安装步骤。操作步骤见 [macOS 桌面权限](computer-use-spec.md#macos-桌面权限)。

- `aap mcp serve aap` 直接通过标准输入输出运行 Hub，客户端关闭输入流后退出。需要跨版本热重载时使用 `aap mcp config aap` 返回的 Supervisor 配置。
- 通过 Hub 的 `aap_discover` 查询 `browser.review`，在 `browser_task` 使用 `advanced.review`。手机验收传 `advanced.viewport.mobile=true`，核对 `review.context.mobileVerified`。详见[网页走查与接管](web-review.md)。

## 2. `aap doctor` — 全链路体检、僵死锁自愈与滚动 GC

```text
aap doctor [--fix] [--gc] [--dry-run] [--json]
```

检查并自愈：
1. Node 版本（`>=22.18.0`）与独立 CLI 垫片状态；
2. `updates/current/mcp` 固定热重载指针与 `.generation`；
3. Chrome Native Host 固定路径与在线扩展 `/ready` 探活；
4. Windows 和 macOS 桌面助手可用性与 GitHub Releases 凭据链。macOS 优先检查 `~/Applications/AAP Desktop Helper.app`，再检查当前安装的 Computer MCP 与源码目录下的 bin、Rust release 和 debug 可执行文件；就绪时报告路径、bundle 版本与签名（ad-hoc / 签名身份），缺失时给出 `setup-macos.mjs --install --wait` 等下一步；
5. 状态内核 `~/.local/share/aap/state/aap.db` 健康、表数红线（≤5 表）、Recipe JIT 生命周期新陈代谢与陈旧账本清理（`--gc` / `--fix` 自动归档沉睡配方、清理超期僵尸配方、将超时 `pending` 审批标为 `expired`，保留未决隐式和显式操作供对账，存在未决操作时体检报告警告）；
6. 跨进程僵死锁扫描与自动回收（`--fix`）；
7. 托管截图、成品录屏、MCP Trace 与 `index.jsonl` 配额滚动清理（`--gc` 或 `--fix`，支持 `--dry-run`）；
8. L2 本机小模型网关可达性（非阻断；无网关时 L0/L1 确定性链路仍完整可用）。

## 3. `aap update` — 无感热切升级与一键回滚

```text
aap update status [--json]
aap update check [--source github|local|git] [--version <tag>] [--only <list>] [--json]
aap update [apply] [--source github|local|git] [--version <tag>] [--only <cli,mcp,extension,native-host,skill>] [--client <Agent|all>] [--dry-run] [--force] [--skip-build] [--json]
aap update rollback [--to <release>] [--json]
```

- 本地源码改完 MCP / 扩展后执行 `aap update --source local --only mcp,extension,native-host --json`，引擎自动同步 `updates/current/*`、写入 `.generation` 触发 Supervisor 热重载，并向在线扩展发 `POST /reload`（无头实例自动重启）。
- GitHub 更新核对请求标签、发行清单和标签对应的提交。无法确认提交时停止更新。发行标签与组件独立版本可以不同。同一发行标识不得替换内容，同版组件内容冲突会中止更新。
- 更新与回滚共用跨进程租约。`activeUpdate.sources` 逐项记录组件来源，清理时保留当前、上一版本所引用的快照和最近五份快照。显式回滚需要完整的激活记录与来源快照。
- 重复应用已验证的活动包且入口完整时，`applied` 为空。进程中断后重新执行更新或回滚，持锁后先恢复未提交的本地切换。客户端配置、全局链接和主机注册发生在本地提交之后，失败时先核对实际状态再处理。单独更新 Native Host 需要匹配的活动 MCP 脚本。

## 4. `aap recipe` — 确定性执行配方与安全拦截策略

托管于单文件 SQLite 状态内核 `~/.local/share/aap/state/aap.db`：

```text
aap recipe list [--domain browser|desktop] [--origin <url|app>] [--all] [--json]
aap recipe show <name> [--json]
aap recipe save <name> --domain browser|desktop --steps '<JSON数组>' [--description <说明>] [--json]
aap recipe compile-from-trace <traceId> [--name <name>] [--domain desktop|browser] [--merge] [--dry-run] [--json]
aap recipe prune [--dry-run] [--json]
aap recipe remove <name> [--json]
aap recipe policies [--domain browser|desktop] [--all] [--json]
aap recipe policy-set <ruleId> --pattern <正则> --action <allow|require_approval|require_human_approval|deny> [--domain all|browser|desktop] [--risk low|medium|high|critical] [--description <说明>] [--disable|--remove] [--json]
aap recipe approve <approvalId> [--reject] [--json]
aap recipe reconcile <operationId> --effect <applied|not_dispatched> [--json]
aap recipe policy-mode [standard|strict] [--json]
```

- 命名配方作为 JIT 热缓存管理：支持按 `--origin` 过滤活跃高健康分（近 10 次滑窗）配方、`--merge` 同构骨架自动合并升版、连续失败 3 次自动熔断、`aap recipe prune`（及 `aap doctor --gc`）自动归档沉睡配方与清理超期僵尸配方。
- `policy-mode strict` 下，高危策略、`dryRun` 写预演或 DOM 高危点位拦截票据禁止由 MCP Agent 自批，须经宿主 MCP Elicitation 或人类终端运行 `aap recipe approve <approvalId>` 放行（并展示精确的 `grantScope` 点位范围）；重入执行自动挂载 CDP 点位白名单写锁，仅放行已授权点位，超次或越界写操作被 403 物理熔断。不确定写终态可由人类终端执行 `aap recipe reconcile <operationId> --effect applied|not_dispatched` 完成对账恢复。

## 5. `aap trace` — 全系统脱敏轨迹浏览、单条诊断与优化分析

```text
aap trace list [--source all|hub|browser|desktop] [--aap-version <ver>] [--tool <name>] [--status ok|failed|blocked] [--operation <id>] [--recipe <name>] [--anomaly <tag>] [--limit N] [--json]
aap trace show <traceId> [--source all|hub|browser|desktop] [--tree] [--events] [--limit N] [--json]
aap trace analyze [--source all|hub|browser|desktop] [--aap-version <ver>] [--tool <name>] [--by-version] [--days N] [--since <Nh|Nd>] [--include-localhost] [--compare <vA>..<vB>] [--json]
aap trace suggest --sample <file> [--mode rules|prepare|system-one|replay] [--receipt <file>] [--json]
aap trace runtime [--component <name>] [--kind <name>] [--limit N] [--json]
```

- `list` 和 `analyze` 的 JSON 包含各域的 `coverage`。空样本的成功率为 `null`。用 `taskMetrics` 查看去除 Hub 转发重复后的每次成功调用数、模型请求、Token 和 P95。对比版本前检查 `versionComparison.comparable` 与 `reasons`，详见[指标口径](trace-diagnosis.md)。
- Trace 分析仅为达到频次与收益门槛、且有可编译详情的工作流推荐配方。每组按新到旧检查最多 10 份留存详情，跳过缺失、损坏、失败与预演记录。推荐命令仅预演，不自动写入。容量清理在原有配额内最多为高频成功工作流优先保留 5%（上限 25 份），未确认结果优先，过期时间不变。
- Hub 可用 `aap_resume({op:"status",traceId})` 查询浏览器、桌面或 Hub 轨迹对应的操作账本。已知操作号时优先传 `operationId`。父子关联限可读取的索引窗口，多条命中报 `AMBIGUOUS_OPERATION`。查无记录不能证明未执行。取消后下游静默时，Hub 等待一秒收尾，返回 `TASK_CANCELLED`。若效果未知，先在目标端核实，禁止自动重放。
- 默认 `--source all` 聚合 Hub、Browser Use 与 Computer Use 全部工具的脱敏轨迹；`show` 输出耗时瀑布、关联截图、父子调用树与自动根因诊断；`analyze` 输出阶段耗时归因、定位健康度、Recipe 沉淀候选与版本回归对比；`runtime` 查看 Supervisor / Helper / CLI 更新生命周期事件。

- `suggest` 仅接受一条经人工脱敏的独立失败样本。默认 rules 离线运行，prepare 预览最小请求，replay 必须配合 `--receipt <file>` 离线核对同一请求的回执，system-one 仅在嵌入式宿主注入已授权的 MCP 回调时可外发一次。JSON 保留 `category`，在 `outcome` 中给出跳过、复核或细分建议。明确缺证或否定时转复核。非法样本输出 JSON 错误并返回非零退出码。详见[输入限制、接入示例和离线回放](trace-diagnosis.md)。

## 6. `aap version` — 离线全组件版本查询

```text
aap version [--json]
```

离线输出 CLI、各 MCP、Chrome 扩展、产品 Skill、Native Host 协议摘要与当前激活快照信息。
