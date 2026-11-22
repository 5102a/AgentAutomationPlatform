# 业务 Task-Agent 可变脚手架层

本目录是 M3（v12）业务 Task-Agent Harness 子轨的**可变层**，作用域标识为 `business`，允许的仓库相对路径只有 `harness/business/` 一个前缀。

## 定位

业务子轨与 Coding Harness（`general`、`repo-aap`）以及工作台自迭代（`uig`）**物理隔离**：三边各有独立目录前缀，互不包含、互不覆盖。本层只承载三类资产：

| 资产 | 位置 | 形态 |
| --- | --- | --- |
| 业务 Task-Agent 提示词模板 | 本目录内 | 纯文本模板，无插值以外的执行语义 |
| 摘要格式约定 | 本目录内 | 面向业务交付的结构化摘要样式 |
| 声明式策略 | `policies/` | 纯 JSON，由固定白名单解析器读取 |

本层**不得**承载平台源码、评测脚本、账本或迁移；这些属于 TCB（可信计算基），永久不可由自改进通道修改。

## 物理边界与守卫

本层只能靠「行为描述」说明边界，**不得写出任何具体的源码目录或模块路径字面量**：`harness-check` 的 `checkBusinessHarnessScope` 会把本层里出现的平台源码目录、包目录、工作台源码目录与仓内技能目录前缀一律判为越界。理由与通用层去实体化相同——本层要能被静态核验为「不承载、不引用平台实现」，路径字面量一旦出现，就无法靠静态检查与平台源码分开。需要指代时只写职责，例如「作用域判定策略模块」「业务子轨仓储」「反作弊审计模块」「统计门禁模块」「业务策略加载函数」「候选补丁审计函数」。

- **作用域判定**：可变层作用域策略模块的 `isMutableHarnessPath(path, 'business')` 只放行 `harness/business/` 前缀。越界到通用层、仓内基准层、工作台源码、平台服务源码、包目录、测试目录或迁移目录一律拒绝；命中 TCB 清单或非法路径形态（反斜杠、绝对路径、盘符、`.`/`..`/空段）按受保护处理，宁可多拦。
- **落盘读取**：业务子轨仓储的 `loadBusinessBriefPolicy` 在读取前先做作用域校验，再用 `realpath` 重新核对真实路径仍落在本目录内，防止符号链接/目录联接把读取引到本层之外。
- **补丁审计**：`auditBusinessCandidate` 复用既有反作弊审计模块的 `auditCandidateDiff`，对候选补丁做 TCB/作用域、伪造回执、硬编码题号与环境变量读取、Occam's Razor 行数上限四项硬审计。
- **统计门禁**：`evaluateBusinessCandidateGate` 直接调用统计门禁模块的 `evaluateStatisticalGate`，与 Coding 轨道共用盲测/配对 Bootstrap/Ladder 阈值/成本包络，但题库、指标与预算独立登记。

## 声明式策略

`policies/default-brief-policy.json` 是业务摘要的默认策略，Schema 为 `business-brief-policy-v1`：

```json
{
  "schema": "business-brief-policy-v1",
  "maxBulletCount": 5,
  "maxSummaryChars": 1200,
  "requireActionItems": true,
  "redactSensitivePatterns": true
}
```

解析规则是**零代码执行面**的白名单：

- 只接受上表的五个字段，缺一个、多一个、或多个 `schema` 都 fail-closed；
- `maxBulletCount` 为 1–20 的整数，`maxSummaryChars` 为 1–8000 的整数；
- `requireActionItems` 与 `redactSensitivePatterns` 必须是布尔值；
- 未知字段、非 JSON、超长文件一律拒绝，不做静默截断或补默认值。

### 策略档

| 档位 | 文件 | `maxBulletCount` | `maxSummaryChars` | 用途 |
| --- | --- | --- | --- | --- |
| 基线档 | `policies/default-brief-policy.json` | 5 | 1200 | 既有默认策略，质量门禁的 1.0x 对照 |
| 候选档 | `policies/structured-brief-policy.json` | 7 | 1600 | 候选晋级档案，覆盖多条目风险登记与长合规条款 |

两档共用同一 Schema 与同一解析器，差异只有两个数值上界，因此任何评测差异都能归因到
「条目上限」或「字数上限」，不会混入结构性改动。候选档只有在独立业务题库上通过
四层门禁（确定性补丁审计 + 统计门禁的锚定 / Holdout 配对 / OOD 非劣 / 成本包络）后
才允许成为默认档，晋级失败时保留为并列档案，不替换基线档。

### 独立题库

题库在仓库外，沿用既有约定放在本地基准区（`.local` 下）的业务纪元目录，与 Coding 轨道的
盲测题库在目录、清单结构与评估预算上完全独立：

- 规模 53 题：Dev 6 / Anchor 10 / Holdout 20 / OOD 17，`manifestSha256`
  `ffea5226c930c69ee1d03ab22a6723a8af58cb68ce421d09fb2526fff839fa41`。
- 覆盖四个业务维度：结构化摘要质量、约束遵循、幻觉拦截、空输入与边界处理。
- 判别力只来自两类可归因差异：条目数超上限（基线丢条目）与合规条款落在字数上限之外。
- 判定走真实沙箱与宿主机独占回执，断言脚本只读产物与题面，不执行候选自报结论。

**观测来源如实标注**：题库的「Task-Agent」是题库内确定性业务简报组合器，零模型调用、
零 token 成本；`effectiveCost` 与 `steps` 是确定性工作量单位，`wallMs` 是实测墙钟，
只用于成本包络的一致性核对，不作为模型效能证据。这轮实测证明的是**题库判别力与四层
门禁链路可用**，不代表任何模型 Task-Agent 的真实表现。

## 检查清单

### 结构化业务简报检查清单

[结构化业务简报检查清单](checklists/structured-brief-checklist.md) 是摘要格式约定的可执行版本，
按结构化摘要质量、约束遵循、幻觉拦截、空输入与边界、敏感信息五组列出可逐项核对的检查点。
清单只描述业务要求，阈值一律引用当前策略档，不复制任何数值，因此换档不需要改清单。

## 验证

```text
node scripts/check-harness.mjs
node --test --test-isolation=none tests/rsi-business-track.test.ts
```

回归用例覆盖合法加载、未知字段、值域越界、符号链接逃逸、越界路径、补丁审计与统计门禁的 fail-closed 行为。

## 候选晋级回执

候选档的晋级证据在仓库外，路径与清单摘要如下（不随仓库分发）：

| 项目 | 值 |
| --- | --- |
| 题库 | 本地基准区业务纪元目录，`manifestSha256` 见上 |
| 观测回执 | 本地基准区同名的观测回执文件 |
| 审计 | 真实候选补丁审计，作用域 `business`，通过 |
| 统计门禁 | `pareto_quality_gain`，六项检查全真 |
| 纪元预算 | 隔离 schema 内登记 `maxEvals: 20`，未写入公共 schema |

复核时重跑题库生成器与评测脚本即可复现同一 `manifestSha256` 与同一裁决；两档策略的
差异固定为 `maxBulletCount` 5→7、`maxSummaryChars` 1200→1600。

