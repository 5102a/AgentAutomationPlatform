# 已验证生产回放

[知识库入口](../../README.md) · [运行手册](../../operations.md) · [历史验收回执](../2026-11-21.json)

两支探针重放已验证过的 HTTP 契约。探针只读本机默认端口 `8786`。它们核对实际版本与任务 Trace，并把新回执写到显式指定的本地文件。原始业务标识不需要写入仓库。

- [verify-live-sse.mjs](verify-live-sse.mjs) 实际断开 SSE，按 `Last-Event-ID` 重连，验证增量回放、空闲心跳、无额外事件和 HTTP 错误状态。
- [verify-live-preview.mjs](verify-live-preview.mjs) 发送 HEAD、完整 GET 与四段 Range，核对 SHA、分段字节、缓存策略和版本边界。篡改检测由[可信评测](../../../scripts/rsi-eval.mjs)使用一次性副本。

通过已验证的隐藏命令入口调用 Node，参数顺序如下。输出路径请用仓库内约定的临时目录。本地真实 Trace 先由 SDK 或只读 API 读取任务快照取得。

```text
node docs/evidence/replay/verify-live-sse.mjs <taskId> <任务版本> <游标> <baseline|candidate> <活动发行SHA> <回执.json>
node docs/evidence/replay/verify-live-preview.mjs <baseline|candidate> <活动发行SHA> <taskId> <任务版本> <游标> <产物SHA256> <回执.json>
```

`baseline` 校验修复前的行为，`candidate` 校验已上线的新行为。每支探针需要与历史案例相同类型的真实生产快照，例如已送审且末事件为 `task.review` 的短片任务。
