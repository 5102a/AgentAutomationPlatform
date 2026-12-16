# Trace 失败细分实验

## 预先约定

[合成样本](../tests/fixtures/trace-diagnosis.json) 按 dev 和 holdout 分开。开发集允许调整规则和问题，冻结实现后只跑一次留出集。没有来自用户的日志。Windows、Linux、macOS 复用 Node 标准库，离线运行无需桌面，在线试验需要宿主已连接 System One MCP 并获准外发样本。

- 仅评估失败且没有独立错误码、现有分类为 `execution_error` 的样本。其他标为 skip，要求零模型调用且不产生建议。
- occlusion 要有其他界面元素遮住目标或接收本应交给目标的事件的证据。mismatch 要有实际与期望数据不符的证据。缺证、否定、猜测、多个并存原因归 review。模型要求复核、置信度缺失或低于 0.8 均复核。
- 对照现有分类、双语规则、同样规则预筛后再调用一次 `choose_one`。串行，单次最多 15 秒，不重试。超时、错账或缺账停止。只保留选项编号、置信度、复核标志、耗时与费用等非识别回执。
- 分母为非 skip。覆盖量为给出细分类的条数，误判含给 review 样本强行分类，漏判为应细分却没有正确细分，复核量为没有细分。记录调用数、已知美元费用和逐样本端到端耗时（复用已连接客户端，不计进程冷启动）。无 token 字段时不估算。
- 留出集相较规则至少多正确细分 3 条、无新增误判、无跳过违规且回执完整才记为本样本有增益。无论结果如何，仅保留显式旁路，不作为自动处理依据。

## 接入和关闭

先在本地核对 `aap trace analyze --json` 的失败簇和原错误码。聚类会把部分自定义错误码归入通用桶，不能单凭桶名决定外发。保留独立的 `errorCode`，只把获准的抽象事实写成一条 UTF-8 JSON。不要复制历史索引、页面、地址、账号、输入、日志或指令。下面是独立合成材料。

```json
{"status":"failed","observation":"A floating help card received the click intended for the submit control."}
```

- `status` 为 failed、blocked 或 ok。可选 `errorCode` 为 1 至 80 个 ASCII 字母、数字、点、下划线或连字符。成功、拦截、存在错误码或已有细分类都跳过。不允许额外字段。
- `observation` 为人工改写的单句，最多 160 个 UTF-16 单元，仅允许文字、空格和有限标点。文件上限 2048 字节。校验可拦截常见敏感格式，不能识别人名和所有隐私。审批须绑定实际样本，宿主应只使用受信任的本地文件。
- `aap trace suggest --sample sample.json --json` 默认仅跑规则。`--mode prepare` 仅在需要判断时额外打印 `request`，其中含原样的 observation。请保护标准输出。
- 当区分遮挡和数据不符会改变核查步骤，且人工确认没有矛盾、缺证或多种原因时，才考虑语义辅助。规则能识别部分显式冲突和缺少基准的说法，不能验证事实。下述两种接入方式只选一种。
- 若其他元素收到点击、目标未收到，同时列表应有十二张、实际只有十张，先核对事件接收者和列表计数口径。此类双重证据返回 `review`（`reason=conflict`），`prepare` 不生成请求，`replay` 也不会采纳旧的高置信单选。中文计数线索仅比较同量词的常见写法，单独出现不作归因。其他表述可能漏检，人工发现多因时即使有请求也不要发送或重试动作。
- 普通 CLI 可离线接回一次已授权调用的结果。仅在 `prepare` 给出请求、获准外发该条摘要后，由宿主按原 `request.arguments` 调用 System One 的 `choose_one` 一次。将该 `request` 和同次返回的 `reply` 保存为私有本地 JSON 对象（字段为 `request` 和 `reply`，UTF-8，最多 16384 字节）。要求 `reply.isError` 为 false，`reply.structuredContent` 含原决策、`cost_usd` 和 `elapsed_ms`。不要补造缺失字段。
- 运行 `aap trace suggest --sample sample.json --mode replay --receipt receipt.json --json`。命令不调用客户端，重跑本地规则，仅在仍需判断时读取文件，逐项匹配完整请求（含选项顺序），沿用在线判断阈值。错配、缺账或无法读取回执均转复核。文件包含脱敏原句，用后按隐私要求清理。匹配仅检查本地一致性，不能鉴别回执真伪。
- 在线用法需要宿主提供已经连接的 System One 客户端，显式选择 `system-one`，可能产生外发和费用。独立命令行没有注入时回退到复核。AAP 不加载宿主配置、不接受启动命令、不创建服务。以下示例从项目根目录运行，使用支持 AbortSignal 的 MCP 客户端。

```js
import { runCli } from './dist/cli/index.js';

export async function suggestApprovedFile(client, file) {
  return runCli(['trace', 'suggest', '--sample', file, '--mode', 'system-one', '--json'], {
    chooseOne: (args, signal) => client.callTool(
      { name: 'choose_one', arguments: args }, undefined, { signal },
    ),
  });
}
```

也可直接调用 [diagnoseFailure](../mcp/shared/trace-suggestion.mjs) 并传 `(sample, { approved: true, chooseOne })`。回调接收 `({ state, question, options }, signal)`，返回 MCP 结果（含 `structuredContent`）。每次只处理一条，宿主串行提交并核账，不要启用自动重试。超时会发出取消信号，不能保证上游未计费。缺账、失败或超时先暂停后续提交。关闭时移除回调或使用默认模式。

返回的 `category` 始终保留程序归因，非失败为 null。`outcome` 为 skip、review、occlusion 或 mismatch。review 附原因，细分附来源和人工核查建议。结果不写回 Trace，不参与审批、重试或动作选择。

## 初版实测和复验

执行 `node scripts/trace-diagnosis.mjs` 离线回放[逐条回执](../tests/fixtures/trace-decisions.json)。脚本核对样本与回执 ID、请求摘要、费用、耗时和完整的概率分布。表中时间和费用仅来自初版在 Windows 上对 System One 1.2.0 的单次实测，见输出中的 original。每组另有 4 条 skip，全部跳过。时间按整组串行相加，包括跳过检查，不含读取夹具和写回执。

| 集合 | 方法 | 细分 / 可评估 | 误判 | 漏判 | 复核 | 毫秒 | 调用 | 美元 |
| --- | --- | ---: | ---: | ---: | ---: | ---: | ---: | ---: |
| 开发 | 现有 | 0/10 | 0 | 6 | 10 | 0.492 | 0 | 0 |
| 开发 | 规则 | 3/10 | 0 | 3 | 7 | 1.746 | 0 | 0 |
| 开发 | 规则和语义 | 5/10 | 0 | 1 | 5 | 3236.079 | 5 | 0.000026838 |
| 留出 | 现有 | 0/20 | 0 | 12 | 20 | 0.587 | 0 | 0 |
| 留出 | 规则 | 4/20 | 0 | 8 | 16 | 1.992 | 0 | 0 |
| 留出 | 规则和语义 | 11/20 | 0 | 1 | 9 | 7631.529 | 14 | 0.000076146 |

留出集多正确细分 7 条，代价是多耗时约 7.63 秒。开发集第 4 条和留出集第 12 条因低置信转复核。单问未提供 token 数。合成小样本不能推断线上精度。规则对否定范围、跨句关系的理解有限，需要人工检查。默认保持离线。

## 修正后的离线对照

修正否定句和明确缺证的预筛后，只有仍需语义判断、请求摘要相同且分流结果可复核的回执才参与重算。其余旧回执仅在原始账目中保留。该对照使用已经看过的合成样本，不能作为新的独立留出试验。

| 集合 | 规则正确细分 | 规则误判 / 漏判 / 复核 | 辅助正确细分 | 辅助误判 / 漏判 / 复核 | 复用旧请求 / 原请求 |
| --- | ---: | ---: | ---: | ---: | ---: |
| 开发 | 4/10 | 0 / 2 / 6 | 5/10 | 0 / 1 / 5 | 2/5 |
| 留出 | 4/20 | 0 / 8 / 16 | 11/20 | 0 / 1 / 9 | 10/14 |

[冻结摘要](../tests/fixtures/trace-replay-sha256.json) 按组绑定首版完整样本和回执，包含当前不再调用的行。摘要为对解析后的 `JSON.stringify([cases, receipts])` 按 UTF-8 计算的 SHA-256。复验时先核对摘要，再检查逐条账目和当前路由。不要用待查文件自行重建基准。可用 Git 中首版的两份夹具独立计算。对白名单字段中缺省的可选值，记录时直接省略，保证 JSON 落盘前后结果一致。

开发集规则多正确细分 1 条，两组辅助结果均未改变。复用回执对应历史费用分别为 0.000010962 和 0.000055230 美元。此次没有外发或计费，没有修正后的在线耗时。回放输出将复用数量和历史费用分别记作 reusedCalls 和 reusedReceiptUsd。

若提供概率分布，必须完整覆盖三项、值在零到一之间、总和与一相差不超过百万分之一，且所选项不能低于最高项。异常回执转复核。评测还要求单次有非负费用和整数毫秒回执。校验失败停止本组，不将未校验内容写入记录。按失败的样本 ID 核账后再决定下一步。

如需在独立授权下重新测量，使用 [evaluate](../scripts/trace-diagnosis.mjs) 的 `evaluate('dev', { chooseOne, record })` 或 `evaluate('holdout', { chooseOne, record })`。仅对上述合成样本使用，先检查夹具，再提供同一回调和逐行落盘的 `record(row)`。新结果单独保存，不覆盖已冻结的对照。

## 索引覆盖与任务统计

CLI 的 trace list、trace analyze 和 MCP 的 list、optimize 在 JSON 中返回每域 coverage。默认每域最多读取索引尾部 4 MiB、5,000 条，未过滤列表可使用更短的尾窗。indexBytes、bytesRead、scanned、invalidLines、truncated 说明过滤前的读取范围，oldestAt 和 newestAt 为有时间戳的首尾样本。已轮转的历史不可见，truncated 为 false 也不保证请求的时间窗有完整留存。空样本 successRate 为 null，缺失错误详情单列 missing_error_detail。索引与详情各自轮转，索引命中后仍可能查不到详情。

默认 Trace 详情按 14 天硬期限回收。条数或字节超限时，优先保留尾部 4 MiB 索引中最近 500 条失败、拦截或未决记录的详情，同级先淘汰旧文件。仍超限时这些详情也会淘汰，单轮删除数继续受 GC 预算限制。

totalTraces 和 successRate 统计各层调用回执。总体、按工具、按版本另给 taskMetrics，只统计 browser/desktop 的 task 和 batch。可见父子关系去掉父层转发，按版本、工具与显式 operationId 合并重试。由目标生成的 browser_implicit 编号会跨次复用，因此与无编号调用一样逐条计入 unlinkedCalls。成功任务至少有一次成功且该次无未决标记。callsPerSuccess、tokensPerSuccess 计算这些任务在窗口内的平均调用次数和 Token，含同操作号的失败尝试。modelRequestsPerSuccess 和 p95ModelRequests 计算有完整模型调用计数的成功任务，分母为 modelSamples。缺失用量或仅有 Hub 转发记录的任务不参与 Token 均值，tokenSamples 为实际分母。p95Calls、p95Tokens、p95DurationMs 按成功任务取最近秩，耗时累加各次调用，缺测返回 null。过滤和截断会影响分母，未关联的调用无法推断是否属于同一个用户目标。

versionComparison.delta 保留描述性差值。comparable 要求不同已知版本各至少 20 条，同一版本没有混用多个已知提交，平台、域、工具、目标、已记录模型和步骤指纹的样本构成一致，且操作号、用量、耗时、完成证据和索引覆盖无已知缺口。reasons 给出不满足条件的原因。20 条是 P95 可取第 19 个顺序统计量的最低观察门槛，不代表统计显著。

## 配方候选

成功任务写索引时，对不超过 512 KiB 的完整本地轨迹复用配方编译器，质量合格后将步骤骨架、坐标与可用目标描述合成 workflowHash。workflowGoal 只参与哈希，不写入索引。旧索引缺指纹时保留观察计数，不生成编译命令。按域、工具、目标和指纹分组，同一显式操作号只计一次，隐式操作按独立轨迹计数。至少三次成功且为 L2 任务、平均耗时至少两秒或平均至少三步时才给出 dry-run 建议。未决回执不参加晋升。命令仅供审查，仍需检查最新轨迹和目标端状态。
