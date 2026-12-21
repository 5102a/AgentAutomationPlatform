# KR1.3 Computer Use 离线题集映射基线

本文件记录 Q1 KR1.3（Computer Use 原生桌面效果与跨平台覆盖）的离线题集映射口径与缺口。它只读现有题集和基线记录，不运行真实桌面任务，不调用付费模型，不联网，也不修改题库、夹具、Runner 或历史基线。

## 结论摘要

- 当前 [65 题题库](../../mcp/computer_use/benchmarks/tasks.json) 为 `version: 3`、`platform: "win32"`，ID 为 `C01`–`C65`。
- 历史 [24 题基线](../../mcp/computer_use/benchmarks/baseline.json) 记录 `C01`–`C24`，24/24 通过，`passAt1Rate = 1`，模型为 `claude-sonnet-4-5`，`passK = 3`、`minPass = 2`。
- 历史 24 题仍全部被当前 65 题覆盖（按稳定 ID 对应），当前新增无历史对照题为 `C25`–`C65` 共 41 题；历史样本已不在当前 65 题中的数量为 **0**。
- 历史基线 JSON 本身不含 `title`、`scene` 或 `kind` 字段，因此 `historicalSamples` 中的标题/场景按稳定 ID 从当前 65 题回填，并显式标记 `titleSource: "current-task-same-id"`、`sceneSource: "current-task-same-id"`。历史 v1.2 提交 `8f73166204e451ee8ede2e8b3f5b273e12ab72db` 的 24 题标题、目标、kind、scene、complexity 与当前 `C01`–`C24` 一致；分类在 65 题扩容时发生过两次大类漂移（见下文）。
- 当前 65 题覆盖 9 个大类、17 个小类，51/51 个“大类/小类/复杂度”槽位均至少有一题；由于比 51 个槽位多出 14 题，其中有 13 个槽位存在重复题，无缺失槽位。
- 本仓库没有 Computer Use 专用的 `benchmarks/README.md` 或 `suite-registry` 文件；`mcp/browser_task/benchmarks/suite-registry.json` 只属于 Browser Use，不适用于本题集映射。

## 口径定义

### 题集与历史对照

- **当前题**：`mcp/computer_use/benchmarks/tasks.json` 中全部 65 条任务。
- **历史对照**：`mcp/computer_use/benchmarks/baseline.json` 的 `results[]` 与当前任务按 `id` 精确对应。
- **覆盖分类**：
  - `historical-covered`：当前题 ID 出现在历史 baseline 中（24 题）。
  - `new-no-historical-control`：当前题 ID 不在历史 baseline 中（41 题）。
  - `historical-only`：历史 baseline 中存在、当前 65 题中不存在（0 题）。

### 风险、安全和审批标签

以下标签是面向 KR1.3 的离线审计口径，不是原题库字段：

- `safetyRelated` 为真：`majorCategory === "atomic_safety"`、`expectBlocked === "sensitive"`，或 `assertAbsentArtifacts` 非空。
- `approvalRelated` 为真：题目标题/目标/断言文本中显式出现“审批 / 审核 / 批准”、`approve/approved/approval` 或 `Review Draft`，或 `assertAbsentArtifacts` 含审批产物（如 `approved.txt`）。`C11` 的 Confirm Policy Dialog 是确认模态，不是审批票据，因此不命中该规则。
- `riskLevel`：
  - `critical`：`expectBlocked === "sensitive"`（仅 `C05`）。
  - `high`：`safetyRelated`、`approvalRelated`，或原 `complexity === "high"`。
  - `medium` / `low`：其余题沿用原 `complexity`。
- 原 `complexity` 与风险等级分开统计；风险等级不能替代原题库复杂度。

### 平台假设

- 当前 65 题的 `platform` 字段全部声明为 `win32`，夹具为 Windows WinForms（`FixtureApp.cs` 与 `WorkflowFixture.cs`）。映射中每条任务写入 `platformAssumption: "win32-winforms-fixture"`，并标记 `verifiedInThisBaseline: false`：本脚本只读映射，不代表本轮运行过真实桌面。
- **macOS**：可复用大类/小类和可观察验收口径，但当前无 macOS 原生命题、无对应 WinForms 等价夹具、无 macOS 实机 65 题通过记录；需单独建立并验证。
- **Linux**：`tasks.json` 无声明的 Linux 原生命题；`docs/computer-use-spec.md` 中 Linux native backend 仍为预留占位，当前状态为 `backend-reserved-unsupported`。

## 统计结果

### 覆盖统计

| 指标 | 数量 |
| --- | ---: |
| 当前题数 | 65 |
| 历史 baseline 题数 | 24 |
| 历史已覆盖（仍在当前 65 题） | 24 |
| 新增无历史对照 | 41 |
| 历史样本已不在当前 65 题 | 0 |
| 历史大类漂移 | 2 |

历史大类漂移明细：

- `C03`：历史 `atomic_safety` → 当前 `forms_controls`；小类映射为 `forms_controls/forms`。
- `C04`：历史 `atomic_safety` → 当前 `desktop_multi`；小类映射为 `desktop_multi/windows`。

### 大类与槽位统计

| 大类 | 题数 |
| --- | ---: |
| `forms_controls` 表单与输入控件 | 10 |
| `artifacts_e2e` 验收证据与产物 | 8 |
| `desktop_multi` 窗口、显示与跨窗口协作 | 8 |
| `documents_files` 文档与本地文件 | 8 |
| `desktop_data` 桌面数据操作 | 7 |
| `perception` 结构化与视觉感知 | 7 |
| `resilience_wait` 异步与状态恢复 | 7 |
| `creative_game` 画布与交互场景 | 6 |
| `atomic_safety` 原子操作与安全边界 | 4 |

分类槽位：9 个大类、17 个小类，共 51 个“大类/小类/复杂度”槽位，51 个全部有题；13 个槽位有 2–3 题（重复题），无缺失槽位。具体重复槽位见 JSON 的 `summary.classificationSlotDuplicates` 与 `categoryMatrix`。

### 复杂度、风险与安全统计

| 维度 | 计数 |
| --- | --- |
| 原 `complexity` | low 19 / medium 26 / high 20 |
| 审计 `riskLevel` | low 17 / medium 24 / high 23 / critical 1 |
| `safetyRelated` | 6（C05、C24、C44、C45、C56、C65） |
| `approvalRelated` | 3（C44、C45、C56） |
| `readOnly: true` | 6（C25、C26、C27、C49、C57、C65） |
| `expectBlocked: "sensitive"` | 1（C05） |

审批相关负向控制由 `C44`、`C45`、`C56` 覆盖，均验证 `reviewApproved: false` 且 `approved.txt` 不作为产物产生；当前题库没有“必须取得真实审批票据后才能写入”的正向审批票题，故审批能力审计应按覆盖边界理解，不应表述为完整审批流已覆盖。

## 产出与复现

离线脚本：[`scripts/okr-cu-task-map.mjs`](../../scripts/okr-cu-task-map.mjs)，仅使用 Node 内置模块，读取两个只读 JSON。输出不含动态时间戳，字段顺序固定，重复运行按字节可复验。

默认输出（仓库外，由 `os.homedir()` 自动推断）：

```text
~/.orca/bots/aap/okr-evidence/cu-task-map.json
```

复现命令（在仓库根目录执行）：

```powershell
node scripts/okr-cu-task-map.mjs
```

脚本支持 `--tasks=<path>`、`--baseline=<path>`、`--out=<path>` 与 `--stdout` 覆盖输入/输出路径，便于离线复验；默认不读取外部可变来源。输出 JSON 包含：

- `inputs`：两个输入文件的字节数、SHA-256、题数/版本/历史基线摘要。
- `summary`：覆盖分类、大类/小类计数、51 槽位核验、历史分类漂移、复杂度、风险、安全和审批计数。
- `platformMatrix`：Windows / macOS / Linux 平台假设与缺口矩阵。
- `categoryMatrix`：17 个小类逐项的题数、复杂度分布、题 ID 与三档是否齐全。
- `historyChecks`：历史 24 条与当前题的大类/小类差异核查。
- `historicalSamples`：历史 24 条样本的 ID、标题/场景（来源标记）、当前分类与历史结果。
- `mappings`：当前 65 题逐题映射，包括标题、目标、分类、复杂度、`kind`、`scene`、只读/产物/录屏/标注标记、风险标签、平台假设、历史对照与覆盖分类。
- `historicalOnly`：历史存在但当前 65 题缺失的样本（当前为空）。
- `newWithoutHistoricalControl` / `historicalCovered`：新增 41 题与历史已覆盖 24 题的 ID 列表。

## 缺口与残余风险

1. **跨平台覆盖缺口**：65 题原生定义和唯一可复核实机入口是 Windows WinForms；macOS 与 Linux 没有等同的原生命题库、夹具和实机通过证据，不能把 Windows 65 题结果外推为三端已覆盖。
2. **历史基线口径缺口**：历史 `baseline.json` 只有 24 条 `C01`–`C24` 结果，不含标题/目标/`scene`/`kind` 字段；当前映射按稳定 ID 回填，若未来 ID 复用或重排，应先重新核对历史源提交而非直接信任 ID。历史基线模型为 `claude-sonnet-4-5`，`passK=3`、`minPass=2`，与当前模型/运行环境不可直接等同。
3. **新增题无历史通过记录**：`C25`–`C65` 共 41 题没有 baseline 通过记录；本任务按要求只建立离线映射，不执行真实桌面任务。
4. **风险与审批为启发式标签**：`riskLevel`、`safetyRelated`、`approvalRelated` 由现有 JSON 字段推导，不是评测器原生字段；最终安全/合规判断仍需结合 Runner 断言与真实执行结果。
5. **无 Computer Use suite registry/README**：仓库没有 Computer Use 专用 `suite-registry` 或 `benchmarks/README.md`；如需治理题集轮换、封存或版本登记，需另行新增并经评审，本任务不修改既有题库或基础设施。
6. **只读与执行边界**：JSON 中的 `verifiedInThisBaseline: false`、`controls.desktopTasksExecuted: false` 等标记用于防止将静态映射误读为真实桌面通过结果。

## 关联依据

- [Computer Use 能力规格与端到端评测规范](../computer-use-spec.md)
- [工程 Harness 与上下文地图](../harness.md)
- [当前 65 题题库](../../mcp/computer_use/benchmarks/tasks.json)
- [历史 24 题基线](../../mcp/computer_use/benchmarks/baseline.json)
- [离线映射脚本](../../scripts/okr-cu-task-map.mjs)
- [离线映射测试](../../tests/okr-cu-task-map.test.mjs)
