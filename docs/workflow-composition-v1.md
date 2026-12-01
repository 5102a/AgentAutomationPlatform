# AAP 工作流组合与分支设计 V1

[项目知识库](README.md) · [首版任务交付领域设计](ddd-delivery-v1.md) · [决策记录](decisions.md)

秘书通过 CLI 或 SDK 选择适合本次需求的 Workflow。AAP 按工作流快照推进节点、校验回执并保存任务状态。阶段 Provider 定义交付职责，T3 Provider 提供执行环境。三类定义可以独立新增和版本化，并在派单前按场景组合。

## 三类定义

| 对象 | 定义内容 | 组合规则 |
| --- | --- | --- |
| **Workflow** | 适用场景、必需输入、排除条件、最终交付物、节点及依赖、分支条件和状态流转规则 | 每个节点声明阶段类型、协议版本，并引用阶段 Provider。组合时可以指定该节点使用的 T3 Provider |
| **阶段 Provider** | 阶段类型、下发和回执协议、角色提示词、协作预算、执行所需能力 | 可以有一个默认的 T3 Provider。不同 Workflow 可以重用同一阶段 Provider，并在组合时选择兼容的 T3 Provider |
| **T3 Provider** | T3 执行入口、模型、推理档位、执行能力及可选的基础提示词 | 同一个 T3 Provider 可以承接多个阶段类型。AAP 按能力和执行约束检查它是否适用 |

类别决定阶段职责，能力决定 T3 能否承接。比如开发节点要求开发协议，回执包含候选提交和验证证据。绑定的 T3 Provider 需要能在隔离工作区写入、运行验证并创建本地提交。评审节点要求评审协议和只读检查能力。两类节点可以用同一个 T3 Provider，分别在独立的执行会话内运行。

| 提示词或输入 | 归属 |
| --- | --- |
| 通用执行约定，例如 Windows 命令走隐藏入口、保留验证证据 | T3 Provider 的基础提示词 |
| 本阶段的角色、协作方式和回执要求，例如快速修复由单个 Agent 完成 | 阶段 Provider 的角色提示词 |
| 当前需求、允许修改的范围、上游产物和验收标准 | AAP 按本次任务下发 |

基础提示词需要与阶段约束兼容。例如，带有「每单都启动多路复核」指令的 T3 Provider 无法承接单 Agent 快速修复。只读、禁用子 Agent 等硬限制由执行环境落实。若执行环境无法兑现，AAP 拒绝这组绑定。

## 组合和工作流快照

```mermaid
flowchart LR
    W["Workflow 定义"] --> N["节点与依赖"]
    N --> P["阶段 Provider 版本"]
    P --> T["T3 Provider 版本"]
    N --> S["工作流快照"]
    P --> S
    T --> S
    S --> R["任务运行"]
```

1. **组合时解析引用。** 每个节点选择与阶段类别、协议版本相符的 Provider，并使用它的默认 T3 绑定或一份兼容的替换配置。
2. **发布时生成快照。** AAP 校验入口和终点、DAG 无环且节点可达、分支规则及回执协议。快照固定图结构、运行规则、逐节点的 Provider 版本、T3 配置版本和提示词版本。不同组合可产生不同快照。
3. **派单时固定快照。** 秘书从 CLI 或 SDK 的工作流目录读取适用场景和输入约定。AAP 受理时保存确切的快照 ID，并在派发、恢复和对账时沿用它。发布新快照只影响新建任务，恢复、返工和重规划沿用原实例快照。

使用 `aap task trace <taskId> --json` 查看 `workflowSnapshot`，其中包含快照 ID、Workflow 版本、各阶段 Provider 和 T3 执行 Provider 的绑定版本。

每个流程的类型和交付门槛在接单前就能说明。新增 Workflow 扩展业务场景，新增阶段 Provider 扩展某个阶段的做法，新增 T3 Provider 扩展可选的执行环境。

## DAG 分叉和状态流转

DAG 表达正常推进时的前置依赖。业务分叉由某个已通过阶段的**结构化回执字段**驱动。比如，设计回执返回 `deliveryPath=direct` 或 `deliveryPath=compatible`，AAP 校验字段并按快照选择唯一分支。未选分支的节点跳过，汇合节点只等待已选路径的前置回执。缺少分流依据时暂停并上升，查到多重匹配时暂停并报告配置冲突。

状态机处理正常依赖之外的运行事件。所有阶段都可以上升，收到答复后按任务版本规则恢复。返工按快照退回指定节点。若返工更换了候选提交，依赖旧提交的评审和验收回执失效。如果返工回到分流依据的产生节点，就根据新回执重新选路，并使旧路径中受影响的结果失效。上升、答复和返工都保留在运行记录中。

### 每个决策节点最多 3 个直接业务分支

- **计数范围。** 单个决策节点直接指向的互斥业务路径最多 3 条，兜底业务路径也计入。上升、返工、失败和并行检查使用各自的状态或调度规则。
- **发布门禁。** 加入第 4 条时，AAP 阻止发布该快照，先做拆分评审。评审审视整张 DAG，识别把同一个多选决策人为拆成多层的情况。
- **拆分判断。** 如果秘书派单时已经能辨别路线，而且路线的交付物或验收门槛不同，应拆成独立 Workflow，复用相同的阶段 Provider。如果只有跑完前置阶段才能取得分流依据，而且各路径仍交付同一类结果，优先保留一条 Workflow，并重整分支使其符合上限。

## 例一 快速修复 Node 门禁

**Workflow** 为 `agent.code-quick-fix.v1`。秘书已知问题集中在 `scripts/check-node.mjs`，改动范围明确，有可重复运行的版本边界检查，适合直接派给快速修复。

`任务单 → 快速修复 → 交付`

快速修复节点绑定 `code.quick-fix` 阶段 Provider，再绑定满足单 Agent 执行约束的 T3 Provider。该 Agent 在隔离工作区完成定位、修改、验证和本地提交。AAP 校验改动范围、候选 SHA 和验证证据，交付候选提交。如果发现还必须改公共接口或超出已授权范围，Agent 从当前节点发起上升。秘书可以补充信息，也可以在另一次标准交付派单中引用已有证据。

## 例二 标准交付派单回执追踪字段

**Workflow** 为 `agent.code-delivery.v1`。任务是给任务提交回执增加调用方追踪字段。是否需要照顾只识别旧回执的调用方，要在设计阶段检查真实消费方后才能确定。所有路线最终都交付一个候选提交、独立评审结论和逐项验收证据。

```mermaid
flowchart TD
    D["设计与兼容性调查"]
    D -->|direct| B["直接开发"]
    D -->|compatible| C["开发兼容路径"]
    C --> L["验证旧调用方"]
    B --> R["独立评审"]
    L --> R
    R --> A["逐项验收"]
```

这个快照在设计节点有 **2 条**直接业务分支。直接路线使用开发 Provider，实现并验证新增字段。兼容路线可以绑定另一个开发 Provider，先保留旧回执契约，再由兼容性验证节点复跑旧调用方。两条路线共享设计、评审和验收 Provider。AAP 在汇合处等待实际选中的路径，并确保评审与验收绑定该路径交回的同一个候选 SHA。

## 三权分立与高并发扩展原语（V1.1）

阶段 Provider 与 DAG 节点支持以下物理硬分权字段（实现见 `src/delivery/composition.ts` 与 `src/execution/t3-delivery.ts`）：

- **`stage: "redteam"` + `pathGuard: "tests_only" | "source_only"`**：允许独立红队测试节点与 `develop` 节点并行执行并物理隔离写目录（红队仅允许提交测试文件，开发不可改写红队验收测试）。
- **`upstreamProjection: "full" | "contract_only" | "blind_diff"`**：宿主在写入 `.aap-stage-input.json` 前按投影规则物理裁剪上游上下文；`blind_diff` 剥离开发阶段的自证 `summary` 与 `evidence` 实现真盲审，`contract_only` 仅保留 `scout` / `design` 契约情报。
- **`requireP0Evidence: true`**：评审协议 2 启用无证据不得否决门禁，每条 `p0Findings` 必须携带可核验的 `evidence` 或 `contractRef`。
- **`needsRuntimeSlot: true`**：宿主通过 `src/execution/runtime-slots.ts` 为验收/联调节点动态分配独占端口段、测试库 Schema 与浏览器 Profile，结束后自动释放。

对应内置三权分立工作流见 `workflows/product-delivery.json`（`agent.separation-delivery.v1`、`agent.frontend-delivery.v1`、`agent.backend-delivery.v1`），配套研发 SOP 见 `skills/product-delivery/SKILL.md`。
