---
name: aap
description: AAP（Agent Automation Platform）产品使用指南：当需要使用 AAP Browser MCP（aap_browser_use 及其 browser_profiles/extract/inspect/task/trace 工具）、通过 aap CLI 派发/观测/验收工作流任务、选择启用或创建自定义本地 workflow，或执行 aap update 版本检查、一键升级与回滚时加载。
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
- `aap task archive <taskId>` / `aap task unarchive <taskId>` / `aap task delete <taskId>`：对已完成/取消/失败任务归档（`status` 仅显示归档数量，可随时原样恢复）；仅已归档任务允许物理删除。
- `aap service start | stop | check-config --json`：启停本机 AAP 服务。
- `aap trace list --json` / `aap trace analyze --days 7 --json`：浏览全量归档 Trace（默认落盘在 `~/.local/share/aap/traces/dev/`）、聚类失败根因与降级热点并生成流程优化建议；可直接派发内置工作流 `agent.trace-optimize.v1` 进行定期架构与工作流自迭代优化。

### 工作流目录管理与创建自定义本地 Workflow

AAP 工作流采用**两层目录**，安装 `aap` 后开箱即用：
1. **产品内置共享目录**：随 `aap` 安装/更新自动同步（如 `agent.code-quick-fix.v1`、`agent.code-delivery.v1`），不依赖 AAP 源码仓库。
2. **本机本地目录**：`~/.local/share/aap/workflows/`（可通过 `AAP_LOCAL_WORKFLOWS_DIR` 覆盖）。
   - `selection.json` 记录本机禁用的工作流 ID；
   - 其余 `*.json` 为本机新增或覆盖内置的工作流/Provider 定义（同 `key` 覆盖内置工作流，同 `key@revision` 覆盖 `t3Providers` / `providers`）。

```bash
# 查看本机已安装的内置 + 本地工作流及启用状态（后端未启动也可用）
aap workflow list --local
aap workflow show <workflowId> --local

# 按需选择启用或禁用某个内置/本地工作流（重启 AAP 服务后生效）
aap workflow disable agent.code-delivery.v1
aap workflow enable agent.code-delivery.v1

# 安装或移除自定义本地工作流
aap workflow add ./my-workflow.json --name my-workflow.json
aap workflow remove local.my-quick-fix.v1
```

#### 自定义本地 Workflow JSON 示例
本地 JSON 支持**局部片段**（`t3Providers`、`providers`、`workflows` 均可选），可直接复用内置的 `providers` / `t3Providers`，也可只覆盖本机 T3 实例/模型：

```json
{
  "t3Providers": [
    {
      "key": "t3-local-fast",
      "revision": 1,
      "instance": "claude-dsv41",
      "model": "deepseek-v4.1-flash",
      "effort": "medium",
      "capabilities": ["write_commit", "single_agent"],
      "singleAgentPolicy": "claude-workspace-deny",
      "basePrompt": "在隔离工作区完成最小改动并保留验证证据。"
    }
  ],
  "workflows": [
    {
      "key": "local.my-quick-fix.v1",
      "revision": 1,
      "title": "本机自定义快速修复",
      "appliesWhen": "本机项目局部修复，单 Agent 可直接验证。",
      "excludedWhen": "跨服务变更或需要独立评审。",
      "delivery": "候选提交与逐项验证证据。",
      "deliveryStep": "quick",
      "nodes": [
        {
          "key": "quick",
          "stage": "quick",
          "protocol": 1,
          "provider": { "key": "code.quick-fix", "revision": 2 },
          "t3": { "key": "t3-local-fast", "revision": 1 },
          "needs": []
        }
      ]
    }
  ]
}
```

编写自定义工作流的关键门禁：
- DAG 必须有唯一入口节点（`needs: []`），`deliveryStep` 必须位于 `nodes` 末尾且阶段为 `quick` 或 `accept`。
- `stage: "quick"` 为单节点闭环，绑定的 T3 Provider 必须同时声明 `capabilities: ["write_commit", "single_agent"]` 与 `singleAgentPolicy: "claude-workspace-deny"`。
- 思考强度、并发与 Fast 开关支持三层配置：① 内置共享默认路由（Codex GPT-6.2 Sol 额度充裕，承接 `design` / `develop` 默认 `reasoningEffort=high` + `serviceTier=priority`；Gemini 4 Neon 额度较少，精准用于 `review` 跨模型家族独立评审 `effort=high`；DeepSeek 4.1 Flash 支持最高 90 并发，承接 `quick` / `accept`（`effort=high`）与 `verify-compatible`（`effort=low`），并发有收益时充分并发），且各阶段均内置 `backupT3` 自动降级链（按 `codex → claude-dsv41 → claude-gemini4-neon` 顺序，主 Provider 启动失败时自动切换下一个备用 Provider）；② 本机 `~/.local/share/aap/workflows/` 通过 `t3Providers` / `backupT3` 的 `effort` / `fast` / `maxConcurrency` / `options` 持久化覆盖；③ 单次派单在 `--input` 中传可选 `stageEffort`（如 `{"design":"xhigh","review":"xhigh"}`）动态覆写当次任务的阶段思考强度。
- 含业务分支（`branches`）的决策节点最多 3 条直接互斥分支；使用 `aap workflow add` 安装后重启 AAP 服务生效。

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
