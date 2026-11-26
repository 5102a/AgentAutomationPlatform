---
name: aap
description: AAP（Agent Automation Platform）产品使用指南：当需要使用 AAP Browser MCP（aap_browser_use 及其 browser_profiles/extract/inspect/task/trace 工具）、通过 aap CLI 派发/观测/验收工作流任务，或执行 aap update 版本检查、一键升级与回滚时加载。
---

# AAP 产品使用指南

本 Skill 面向**跨项目使用 AAP 产品**（CLI + Browser MCP + 更新体系），不涉及修改 AAP 平台源码。

---

## 一、Browser MCP（`aap_browser_use`）精准路由

优先按任务复杂度选择最小工具，避免用重型 Agent 跑简单只读任务：

| 场景 | 工具 | 典型耗时 | 关键边界 |
| --- | --- | --- | --- |
| 查询已配对 Chrome Profile 与在线状态 | `browser_profiles` | `< 50ms` | 纯只读，不打开标签页；不确定 `provider` 时先调它 |
| 单页只读提取文本、标题、链接或 CSS 选择器 | `browser_extract` | `~0.6s` | 严格只读，无内部 LLM，不交互不截图；可复用登录态 |
| 确定性 UI 视觉验收、按选择器/坐标画编号标注并输出无损 PNG | `browser_inspect` | `~0.7s` | 单页检查，无内部 LLM；`severity` 支持 `bug`/`warning`/`ok`/`info` |
| 多步交互（填表、点击、筛选、翻页、跨页）或自主 UI 巡检 | `browser_task` | `~6–20s` | 内置子模型循环；在已配对 Chrome 的蓝色 `AAP` 标签分组后台执行，自动关页（传 `keepOpen: true` 保留） |
| 排障或写操作对账 | `browser_trace` | 本地秒读 | 用 `browser_task` 返回的 `traceId` 查最近 100 条脱敏轨迹，跨 MCP 重启可查 |

### 1. 多副本并发（`browser_task` 的 `parallel` 参数）
仅用于可安全读取的页面（独立匿名无头会话，拦截非 GET/HEAD，不复用登录态）：
- `strategy: "race"`（`instances: 2..3`）：多路竞速，首个完成即取消其余副本。
- `strategy: "verify"`：严格多数一致交叉验证，建议在 `goal` 中约定稳定 JSON 输出格式。
- `strategy: "auto"`：先起 1 路，首屏 3.5s 无证据、后续 6.5s 无进展或遇到 502/503/504 时自动补路。
- **混合读写**：把只读预查放进 `parallel.readOnlyGoal`，多数一致后再由唯一实例执行主 `goal`（主写阶段可复用登录态）。

### 2. 写操作防重放与恢复纪律
- 有业务副作用的写操作必须传稳定 `operation: { id, statusUrl }`（`statusUrl` 与 `startUrl` 同源，只读 GET 返回 `{ operationId, state: "applied" | "not_applied" | "unknown" }`）。
- 失败、超时或收到 `RECONCILIATION_REQUIRED` 时，**先查 `browser_trace({ traceId })` 或沿用原 `operation.id` 发起只读对账**，严禁换新 ID 盲目重放写操作。
- 严格遵循回执中的 `error.recovery`（`mode: "agent"` 可按指引恢复；`mode: "human"` 如登录/MFA/验证码/权限须升级人工）。

---

## 二、AAP CLI（`aap`）任务闭环

面向脚本与 Agent 时**始终加 `--json`**。关键约束：
- API 地址强制 `127.0.0.1`（禁止 `localhost`，否则 CLI 主动拒绝，退出码 `2`）。
- 所有接受 `<taskId>` 的命令都支持完整 UUID 或 `aap status` / `aap task list` 中的 4 位以上十六进制短前缀。

### 标准派单与验收闭环
```bash
# 1. 发现可用工作流与严格输入 Schema
aap workflow list --json
aap workflow show <workflowId> --json

# 2. 派单并等待进入待验收/终态（重试复用同一 --idempotency-key）
aap task submit --workflow <workflowId> --title "<标题>" --input '<JSON>' --wait --timeout-ms 300000 --json

# 3. 观测与预览产物
aap status [taskId] --json
aap task preview <taskId> --json

# 4. 验收或退回
aap task decide <taskId> --decision accept --json
```

常用运维观测：
- `aap inbox --json`：查看待审批与待验收汇总。
- `aap approval decide <approvalId> --decision approved|rejected --by <actor> --json`：处理人工审批。
- `aap service start | stop | check-config --json`：启停本机 AAP 服务。

---

## 三、版本观测、一键更新与回滚

AAP 的 CLI、MCP、Chrome 扩展、Native Host 与本产品 Skill 统一按 GitHub Release 版本锁定，可完全脱离源码仓库独立运行（全局入口 `~/.local/bin/aap`）：

```bash
aap version --local              # 离线查看全部组件当前版本与激活快照
aap update check                 # 检查 GitHub Releases 最新版本及差异
aap update --client all          # 一键校验 SHA-256 并升级全部组件与客户端配置
aap update --only mcp,skill      # 仅更新指定组件（cli,mcp,extension,native-host,skill）
aap update rollback              # 一键整组回滚到上一已验证快照
```

### 更新后的生效规则与排障
1. **Chrome 扩展**：文件固定同步至 `~/.local/share/aap/updates/extensions/stagehand/current`。Chrome 首次加载该目录并配对后，后续 `aap update` 会通过 Native Host 自动触发在线扩展重载（保留配对凭据，弹窗右上角显示当前版本号）。
2. **AI 客户端 MCP**：新开会话自动使用最新版；已打开的旧会话需在客户端重连一次 MCP。
3. **私有仓库认证**：自动读取 `AAP_GITHUB_TOKEN` / `GITHUB_TOKEN` / `gh auth token` / 本机 `git credential`。若本机默认 `gh` 账号无仓库权限但有独立配置目录，可前置 `GH_CONFIG_DIR="$HOME/.config/gh-5102a" aap update --client all`。
