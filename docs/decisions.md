# 架构决策记录

[知识库入口](README.md) · [现行架构](architecture.md) · [工程 Harness 与上下文地图](harness.md)

| 决策 | 取舍与生效范围 | 依据 |
| --- | --- | --- |
| **定位为 Personal Agent 物理外骨骼** | 主 Agent 拥有唯一大脑、个人记忆与对话审批主权；AAP 专注真实登录态 Browser Use、原生桌面 Computer Use、确定性 Recipe 回放与安全护栏。严守空闲态 0 常驻后台服务、顶层 0 运行时依赖。 | [现行架构](architecture.md) |
| **有状态面四原语物理分治** | 锁与租约用 OS 跨进程文件租约锁；强事务信任根用单文件 `node:sqlite` WAL（硬顶 ≤5 表：`operations`/`approvals`/`recipes`/`policy_rules`/`kv_meta`）；配置与发版指针用双版本信封原子写 JSON + `.last-good`；高频轨迹与媒体用分片 Append-Only JSONL + 三锁滚动 GC。 | [state-kernel.mjs](../mcp/shared/state-kernel.mjs) · [cross-process-lease.mjs](../mcp/shared/cross-process-lease.mjs) · [atomic-fs.mjs](../mcp/shared/atomic-fs.mjs) |
| **统一精简外骨骼 MCP Hub + 双肢体兼容** | 提供零第三方依赖 `mcp/hub.mjs`（9 核心工具 / `<4.5KB` Schema / ~45ms 冷启；浏览器统一走 L2 `browser_task` 默认 `deepseek-v4.1-flash`，保留桌面外骨骼与 `aap_recipe`/`aap_trace`/`aap_guide`/`aap_resume`），支持 `aap mcp install aap` 一键接入低上下文税模式，同时保留 `aap_browser_use` / `aap_computer_use` 独立挂载与 `supervisor.mjs` 零断连热切及坏版本自动回滚。 | [mcp/hub.mjs](../mcp/hub.mjs) · [mcp/supervisor.mjs](../mcp/supervisor.mjs) |
| **演进宪章与战场权重梯度** | 顺模型红利重投 L0/L1 原语，执行分层严格遵循 `协议/DOM > 语义树(AX/UIA) > 像素视觉`；场景聚焦 **Browser Use 为核心主力**、**Computer Use 为轻量补充（够用即可）**；Desktop 三端按 `macOS > Windows > Linux` 梯度投入，Web 侧深化 `dryRun` 写预演而桌面侧保持克制。 | [演进宪章与当前路线](roadmap.md) |
| **静态架构红线入库** | 顶层运行时依赖为 0、禁止引入重型后端目录、`mcp/shared` 与 `src/cli` 零第三方依赖、`state-kernel` ≤5 表、`skills/aap/SKILL.md` ≤12KB、薄 CLI ≤3,800 行全部固化到静态门禁。 | [scripts/check-harness.mjs](../scripts/check-harness.mjs) · [tests/harness.test.ts](../tests/harness.test.ts) |
| **L2 原语下沉 + 协议副作用边界 + Recipe JIT 缓存** | 将 Shadow DOM/Iframe、拖拽、上传、弹窗、多 Tab 与受控 `eval_action` 下沉至强模型直驱的 L0/L1；只读侧提供 `browser_extract.probe`（配 CDP 403 网络写熔断锁与凭证脱敏），写入侧通过智能 CDP Dry-Run 在后端副作用边界统一把关（放行只读 GraphQL Query、拦截真实变更并生成 `sideEffectHash`）；Recipe 按 JIT 热缓存管理（骨架同构合并 + 近 10 次滑窗健康分 + TTL 归档与 `pruneRecipes` 自动 GC + 按 `origin` 按需披露），零新增表。 | [mcp/browser_task/browser-batch.mjs](../mcp/browser_task/browser-batch.mjs) · [mcp/browser_task/browser-readonly-probe.mjs](../mcp/browser_task/browser-readonly-probe.mjs) · [mcp/browser_task/web-dry-run.mjs](../mcp/browser_task/web-dry-run.mjs) · [mcp/shared/state-kernel.mjs](../mcp/shared/state-kernel.mjs) |
